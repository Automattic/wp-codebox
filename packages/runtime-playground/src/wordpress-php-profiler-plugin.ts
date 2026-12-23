export const WORDPRESS_PHP_PROFILER_PLUGIN = "0-wp-codebox-php-profile.php"
export const WORDPRESS_PHP_PROFILER_DATA = "wp-codebox-php-profile"
export const WORDPRESS_PHP_PROFILE_ID_HEADER = "x-wp-codebox-request-id"

/**
 * A must-use plugin that times one WordPress request: every hook callback, plugin and theme load, REST endpoint and
 * dynamic block, with the queries and HTTP requests each one made. It writes one JSON file per request beside itself
 * and names that file in a response header. It does nothing after `expiresAtSeconds`, in case it is left behind.
 */
export function wordpressPhpProfilerPlugin(expiresAtSeconds: number): string {
  if (!Number.isSafeInteger(expiresAtSeconds)) throw new Error("expiresAtSeconds must be an integer")
  return PLUGIN.replace("__EXPIRES_AT__", String(expiresAtSeconds))
}

/** When an installed profiler stops working, or undefined when the text is not this plugin. */
export function wordpressPhpProfilerExpiry(plugin: string): number | undefined {
  const match = /^if \( time\(\) >= (\d+) \|\| /m.exec(plugin)
  return match ? Number(match[1]) : undefined
}

const PLUGIN = String.raw`<?php
/**
 * Plugin Name: WP Codebox PHP profile
 * Description: Temporary. Installed and removed by a wp-codebox browser session.
 */

if ( time() >= __EXPIRES_AT__ || PHP_SAPI === 'cli' || PHP_SAPI === 'phpdbg' ) {
	return;
}
defined( 'SAVEQUERIES' ) || define( 'SAVEQUERIES', true );

// Conditional, so PHP does not declare the class before this check runs.
if ( ! class_exists( 'WP_Codebox_PHP_Profile', false ) ) :

final class WP_Codebox_PHP_Profile {
	const MAX_CALLBACKS = 25;
	const MAX_QUERIES   = 15;
	const MAX_HTTP      = 20;

	private static $id;
	private static $boot_ms;
	private static $stack      = array();
	private static $entries    = array();
	private static $queries    = array();
	private static $http       = array();
	private static $http_start = null;
	private static $seen       = array();
	private static $wrappers;
	private static $skipped    = array();
	private static $query_index = 0;
	private static $query_count = 0;
	private static $query_ms    = 0.0;

	public static function start() {
		self::$id       = bin2hex( random_bytes( 8 ) );
		self::$boot_ms  = self::elapsed_ms();
		self::$wrappers = new SplObjectStorage();
		if ( ! headers_sent() ) {
			header( 'X-WP-Codebox-Request-Id: ' . self::$id );
		}
		register_shutdown_function( array( __CLASS__, 'write' ) );

		add_filter( 'all', array( __CLASS__, 'on_hook' ), PHP_INT_MIN );
		add_action( 'muplugins_loaded', array( __CLASS__, 'begin_load' ), PHP_INT_MAX );
		foreach ( array( 'network_plugin_loaded', 'plugin_loaded' ) as $hook ) {
			add_action( $hook, array( __CLASS__, 'end_plugin_load' ), PHP_INT_MIN );
			add_action( $hook, array( __CLASS__, 'begin_load' ), PHP_INT_MAX );
		}
		add_action( 'setup_theme', array( __CLASS__, 'begin_load' ), PHP_INT_MAX );
		add_filter( 'rest_request_before_callbacks', array( __CLASS__, 'begin_rest' ), PHP_INT_MAX, 3 );
		add_filter( 'rest_request_after_callbacks', array( __CLASS__, 'end_rest' ), PHP_INT_MIN );
		add_filter( 'register_block_type_args', array( __CLASS__, 'wrap_block' ), PHP_INT_MAX, 2 );
		add_filter( 'pre_http_request', array( __CLASS__, 'begin_http' ), PHP_INT_MAX );
		add_action( 'http_api_debug', array( __CLASS__, 'end_http' ), PHP_INT_MIN, 5 );
	}

	/** Runs before each hook's callbacks, and wraps the ones not wrapped yet under their original ids. */
	public static function on_hook( $hook ) {
		global $wp_filter;
		if ( 'plugins_loaded' === $hook ) {
			self::drop_load();
		} elseif ( 'after_setup_theme' === $hook ) {
			self::end_load( 'theme:' . get_stylesheet() );
		} elseif ( 'shutdown' === $hook ) {
			// exit skips the wrappers' cleanup, so a callback that ended the request is still open.
			self::leave( 0 );
		}
		if ( 'all' === $hook || ! isset( $wp_filter[ $hook ] ) || ! $wp_filter[ $hook ] instanceof WP_Hook ) {
			return;
		}
		$callbacks = $wp_filter[ $hook ]->callbacks;
		if ( isset( self::$seen[ $hook ] ) && self::$seen[ $hook ] === $callbacks ) {
			return;
		}
		$changed = false;
		foreach ( $callbacks as $priority => $entries ) {
			foreach ( $entries as $id => $entry ) {
				$wrapper = self::wrap( $entry['function'], (string) $hook, 'hook' );
				if ( null !== $wrapper ) {
					$callbacks[ $priority ][ $id ]['function'] = $wrapper;
					$changed = true;
				}
			}
		}
		if ( $changed ) {
			$wp_filter[ $hook ]->callbacks = $callbacks;
		}
		self::$seen[ $hook ] = $callbacks;
	}

	private static function wrap( $callback, $hook, $kind ) {
		if ( ( $callback instanceof Closure && isset( self::$wrappers[ $callback ] ) ) || ( is_array( $callback ) && __CLASS__ === $callback[0] ) ) {
			return null;
		}
		$described = self::describe( $callback );
		if ( null === $described ) {
			self::$skipped[ $hook . '|' . ( is_string( $callback ) ? $callback : '' ) ] = true;
			return null;
		}
		list( $name, $source ) = $described;
		$wrapper = static function ( ...$args ) use ( $callback, $name, $source, $hook, $kind ) {
			$depth = WP_Codebox_PHP_Profile::enter( $kind, $source, $name, $hook );
			try {
				return call_user_func_array( $callback, $args );
			} finally {
				WP_Codebox_PHP_Profile::leave( $depth );
			}
		};
		self::$wrappers[ $wrapper ] = true;
		return $wrapper;
	}

	/** Null when the callback can't be wrapped safely: a wrapper would break by-reference parameters. */
	private static function describe( $callback ) {
		try {
			if ( is_string( $callback ) && strpos( $callback, '::' ) ) {
				$callback = explode( '::', $callback, 2 );
			}
			if ( is_array( $callback ) ) {
				$reflection = new ReflectionMethod( $callback[0], $callback[1] );
				$name       = ( is_object( $callback[0] ) ? get_class( $callback[0] ) : $callback[0] ) . '::' . $callback[1];
			} elseif ( is_object( $callback ) && ! $callback instanceof Closure ) {
				$reflection = new ReflectionMethod( $callback, '__invoke' );
				$name       = get_class( $callback ) . '::__invoke';
			} else {
				$reflection = new ReflectionFunction( $callback );
				$name       = $callback instanceof Closure ? 'closure at ' . basename( (string) $reflection->getFileName() ) . ':' . $reflection->getStartLine() : $callback;
			}
			foreach ( $reflection->getParameters() as $parameter ) {
				if ( $parameter->isPassedByReference() ) {
					return null;
				}
			}
			// Anonymous class names contain a null byte and a full path.
			return array( strtok( $name, "\0" ), self::source( (string) $reflection->getFileName() ) );
		} catch ( Throwable $error ) {
			return null;
		}
	}

	private static function source( $file ) {
		if ( '' === $file ) {
			return 'php';
		}
		$file  = wp_normalize_path( $file );
		$roots = array(
			'plugin'    => WP_PLUGIN_DIR,
			'mu-plugin' => WPMU_PLUGIN_DIR,
			'theme'     => get_theme_root(),
		);
		foreach ( $roots as $kind => $root ) {
			foreach ( array_unique( array( $root, (string) realpath( $root ) ) ) as $path ) {
				$path = '' === $path ? '' : trailingslashit( wp_normalize_path( $path ) );
				if ( '' !== $path && 0 === strpos( $file, $path ) ) {
					return $kind . ':' . strtok( substr( $file, strlen( $path ) ), '/' );
				}
			}
		}
		foreach ( array( 'wp-includes/', 'wp-admin/' ) as $directory ) {
			if ( false !== strpos( $file, '/' . $directory ) && 0 !== strpos( $file, wp_normalize_path( WP_CONTENT_DIR ) . '/' ) ) {
				return 'core';
			}
		}
		return 'other:' . basename( $file );
	}

	public static function enter( $kind, $source, $name, $hook ) {
		self::sync_queries();
		$depth         = count( self::$stack );
		self::$stack[] = array( 'kind' => $kind, 'source' => $source, 'name' => $name, 'hook' => $hook, 'start' => hrtime( true ), 'nested' => 0, 'queries' => 0, 'query_ms' => 0.0 );
		return $depth;
	}

	/** Closes every frame above $depth, including any a thrown exception left open. */
	public static function leave( $depth ) {
		while ( count( self::$stack ) > $depth ) {
			self::sync_queries();
			$frame = array_pop( self::$stack );
			$total = hrtime( true ) - $frame['start'];
			$top   = count( self::$stack ) - 1;
			if ( $top >= 0 ) {
				self::$stack[ $top ]['nested'] += $total;
			}
			if ( null === $frame['source'] ) {
				continue;
			}
			$key = $frame['kind'] . '|' . $frame['source'] . '|' . $frame['hook'] . '|' . $frame['name'];
			if ( ! isset( self::$entries[ $key ] ) ) {
				self::$entries[ $key ] = array( 'kind' => $frame['kind'], 'source' => $frame['source'], 'name' => $frame['name'], 'hook' => $frame['hook'], 'calls' => 0, 'total' => 0, 'self' => 0, 'queries' => 0, 'query_ms' => 0.0 );
			}
			++self::$entries[ $key ]['calls'];
			self::$entries[ $key ]['total']    += $total;
			self::$entries[ $key ]['self']     += $total - $frame['nested'];
			self::$entries[ $key ]['queries']  += $frame['queries'];
			self::$entries[ $key ]['query_ms'] += $frame['query_ms'];
		}
	}

	/** Credits queries made since the last call to whatever has been running since then. */
	private static function sync_queries() {
		global $wpdb;
		$log = isset( $wpdb->queries ) && is_array( $wpdb->queries ) ? $wpdb->queries : array();
		$end = count( $log );
		if ( $end < self::$query_index ) {
			self::$query_index = 0; // Something emptied the log.
		}
		$top = count( self::$stack ) - 1;
		for ( ; self::$query_index < $end; ++self::$query_index ) {
			if ( ! isset( $log[ self::$query_index ][0], $log[ self::$query_index ][1] ) ) {
				continue;
			}
			$sql = (string) $log[ self::$query_index ][0];
			$ms  = 1000 * (float) $log[ self::$query_index ][1];
			++self::$query_count;
			self::$query_ms += $ms;
			$source = 'unattributed';
			$name   = '';
			if ( $top >= 0 ) {
				++self::$stack[ $top ]['queries'];
				self::$stack[ $top ]['query_ms'] += $ms;
				if ( null !== self::$stack[ $top ]['source'] ) {
					$source = self::$stack[ $top ]['source'];
					$name   = self::$stack[ $top ]['name'];
				}
			}
			$sql = self::fingerprint( $sql );
			$key = $source . '|' . $name . '|' . $sql;
			if ( ! isset( self::$queries[ $key ] ) ) {
				self::$queries[ $key ] = array( 'source' => $source, 'name' => $name, 'sql' => $sql, 'count' => 0, 'ms' => 0.0 );
			}
			++self::$queries[ $key ]['count'];
			self::$queries[ $key ]['ms'] += $ms;
		}
	}

	/** Replaces every literal, so no stored value leaves the site. */
	private static function fingerprint( $sql ) {
		$sql = preg_replace(
			array( '#/\*.*?\*/#s', "/'(?:[^'\\\\]|\\\\.|'')*+'?/s", '/"(?:[^"\\\\]|\\\\.|"")*+"?/s', '/\b(?:0x[0-9a-f]+|\d+(?:\.\d+)?)\b/i', '/\s+/', '/\(\s*\?(?:\s*,\s*\?)+\s*\)/' ),
			array( '', '?', '?', '?', ' ', '(?, ...)' ),
			$sql
		);
		return null === $sql ? '(unreadable query)' : substr( trim( $sql ), 0, 300 );
	}

	public static function begin_load( $value = null ) {
		self::drop_load();
		self::enter( 'load', null, '', '' );
		return $value;
	}

	public static function end_plugin_load( $file ) {
		self::end_load( self::source( (string) $file ) );
	}

	private static function end_load( $source ) {
		$top = count( self::$stack ) - 1;
		if ( $top >= 0 && 'load' === self::$stack[ $top ]['kind'] ) {
			self::$stack[ $top ]['source'] = $source;
			self::$stack[ $top ]['name']   = 'load ' . $source;
			self::leave( $top );
		}
	}

	private static function drop_load() {
		$top = count( self::$stack ) - 1;
		if ( $top >= 0 && 'load' === self::$stack[ $top ]['kind'] ) {
			self::leave( $top );
		}
	}

	public static function begin_rest( $response, $handler, $request ) {
		$described = isset( $handler['callback'] ) ? self::describe( $handler['callback'] ) : null;
		$route     = $request instanceof WP_REST_Request ? $request->get_method() . ' ' . $request->get_route() : '';
		self::enter( 'rest', $described ? $described[1] : 'unknown', $described ? $described[0] : 'REST endpoint', $route );
		return $response;
	}

	public static function end_rest( $response ) {
		$top = count( self::$stack ) - 1;
		if ( $top >= 0 && 'rest' === self::$stack[ $top ]['kind'] ) {
			self::leave( $top );
		}
		return $response;
	}

	public static function wrap_block( $args, $block ) {
		if ( ! empty( $args['render_callback'] ) && is_callable( $args['render_callback'] ) ) {
			$wrapper = self::wrap( $args['render_callback'], (string) $block, 'block' );
			if ( null !== $wrapper ) {
				$args['render_callback'] = $wrapper;
			}
		}
		return $args;
	}

	public static function begin_http( $response ) {
		self::$http_start = false === $response ? hrtime( true ) : null;
		return $response;
	}

	public static function end_http( $response, $context, $class, $args, $url ) {
		if ( null === self::$http_start || count( self::$http ) >= self::MAX_HTTP ) {
			return;
		}
		$parts        = wp_parse_url( (string) $url );
		$top          = count( self::$stack ) - 1;
		self::$http[] = array(
			'method' => isset( $args['method'] ) ? (string) $args['method'] : 'GET',
			'host'   => isset( $parts['host'] ) ? $parts['host'] : '',
			'path'   => isset( $parts['path'] ) ? $parts['path'] : '/',
			'ms'     => round( ( hrtime( true ) - self::$http_start ) / 1e6, 2 ),
			'status' => is_wp_error( $response ) ? null : (int) wp_remote_retrieve_response_code( $response ),
			'source' => $top >= 0 && null !== self::$stack[ $top ]['source'] ? self::$stack[ $top ]['source'] : 'unattributed',
		);
		self::$http_start = null;
	}

	private static function elapsed_ms() {
		return max( 0, 1000 * ( microtime( true ) - (float) $_SERVER['REQUEST_TIME_FLOAT'] ) );
	}

	public static function write() {
		self::leave( 0 );
		self::sync_queries();
		$total   = self::elapsed_ms();
		$sources = array();
		$covered = 0;
		foreach ( self::$entries as $entry ) {
			$source = $entry['source'];
			if ( ! isset( $sources[ $source ] ) ) {
				$sources[ $source ] = array( 'source' => $source, 'self_ms' => 0, 'load_ms' => 0, 'query_count' => 0, 'query_ms' => 0.0 );
			}
			$sources[ $source ]['self_ms'] += $entry['self'] / 1e6;
			if ( 'load' === $entry['kind'] ) {
				$sources[ $source ]['load_ms'] += $entry['self'] / 1e6;
			}
			$sources[ $source ]['query_count'] += $entry['queries'];
			$sources[ $source ]['query_ms']    += $entry['query_ms'];
			$covered                           += $entry['self'] / 1e6;
		}
		$callbacks = array_map(
			static function ( $entry ) {
				return array(
					'kind'        => $entry['kind'],
					'source'      => $entry['source'],
					'name'        => $entry['name'],
					'hook'        => $entry['hook'],
					'calls'       => $entry['calls'],
					'self_ms'     => $entry['self'] / 1e6,
					'total_ms'    => $entry['total'] / 1e6,
					'query_count' => $entry['queries'],
					'query_ms'    => $entry['query_ms'],
				);
			},
			array_values( self::$entries )
		);
		$path   = isset( $_SERVER['REQUEST_URI'] ) ? (string) strtok( (string) $_SERVER['REQUEST_URI'], '?' ) : '';
		$action = substr( $path, -15 ) === '/admin-ajax.php' && isset( $_REQUEST['action'] ) && is_string( $_REQUEST['action'] ) ? substr( sanitize_key( $_REQUEST['action'] ), 0, 100 ) : null;
		$record = array(
			'id'                => self::$id,
			'time'              => (float) $_SERVER['REQUEST_TIME_FLOAT'],
			'method'            => isset( $_SERVER['REQUEST_METHOD'] ) ? (string) $_SERVER['REQUEST_METHOD'] : '',
			'path'              => substr( $path, 0, 500 ),
			'ajax_action'       => $action,
			'total_ms'          => $total,
			'boot_ms'           => self::$boot_ms,
			'unattributed_ms'   => max( 0, $total - self::$boot_ms - $covered ),
			'peak_memory_bytes' => memory_get_peak_usage( true ),
			'query_count'       => self::$query_count,
			'query_ms'          => self::$query_ms,
			'queries_captured'  => (bool) SAVEQUERIES,
			'skipped_callbacks' => count( self::$skipped ),
			'sources'           => self::top( array_values( $sources ), 'self_ms', self::MAX_CALLBACKS ),
			'callbacks'         => self::top( $callbacks, 'self_ms', self::MAX_CALLBACKS ),
			'queries'           => self::top( array_values( self::$queries ), 'ms', self::MAX_QUERIES ),
			'http'              => self::$http,
		);
		array_walk_recursive(
			$record,
			static function ( &$value, $key ) {
				if ( is_float( $value ) && 'time' !== $key ) {
					$value = round( $value, 2 );
				}
			}
		);
		$json = json_encode( $record, JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE );
		$file = __DIR__ . '/wp-codebox-php-profile/' . self::$id;
		// The directory goes away when the session closes, possibly during this request.
		if ( false !== $json && is_dir( dirname( $file ) ) && false !== @file_put_contents( $file . '.tmp', $json ) ) {
			@rename( $file . '.tmp', $file . '.json' );
		}
	}

	private static function top( $rows, $key, $limit ) {
		usort(
			$rows,
			static function ( $a, $b ) use ( $key ) {
				return $b[ $key ] <=> $a[ $key ];
			}
		);
		return array_slice( $rows, 0, $limit );
	}
}

WP_Codebox_PHP_Profile::start();

endif;
`
