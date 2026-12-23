<?php
// A stand-in for WordPress with the parts the profiler plugin relies on: WP_Hook's callback ids, the load order of
// actions, $wpdb's query log, and the REST and block filters.
define( 'ABSPATH', __DIR__ . '/' );
define( 'WP_CONTENT_DIR', $_SERVER['DOCUMENT_ROOT'] . '/wp-content' );
define( 'WP_PLUGIN_DIR', WP_CONTENT_DIR . '/plugins' );
define( 'WPMU_PLUGIN_DIR', WP_CONTENT_DIR . '/mu-plugins' );

class WP_Hook {
	public $callbacks = array();
}
class WP_REST_Request {
	public function get_method() {
		return 'GET';
	}
	public function get_route() {
		return '/fixture/v1/thing';
	}
}
class Fixture_DB {
	public $queries = array();
	public function query( $sql ) {
		if ( defined( 'SAVEQUERIES' ) && SAVEQUERIES ) {
			$this->queries[] = array( $sql, 0.002, 'caller' );
		}
	}
}
$wp_filter = array();
$wpdb      = new Fixture_DB();

function add_filter( $hook, $callback, $priority = 10, $accepted = 1 ) {
	global $wp_filter;
	$id = is_string( $callback ) ? $callback : ( is_array( $callback ) ? ( is_object( $callback[0] ) ? spl_object_hash( $callback[0] ) : $callback[0] . '::' ) . $callback[1] : spl_object_hash( $callback ) );
	if ( ! isset( $wp_filter[ $hook ] ) ) {
		$wp_filter[ $hook ] = new WP_Hook();
	}
	$wp_filter[ $hook ]->callbacks[ $priority ][ $id ] = array( 'function' => $callback, 'accepted_args' => $accepted );
	ksort( $wp_filter[ $hook ]->callbacks );
}
function add_action( ...$args ) {
	add_filter( ...$args );
}
function remove_action( $hook, $callback, $priority = 10 ) {
	unset( $GLOBALS['wp_filter'][ $hook ]->callbacks[ $priority ][ $callback ] );
}
function apply_filters( $hook, ...$args ) {
	global $wp_filter;
	foreach ( array( 'all', $hook ) as $name ) {
		if ( ! isset( $wp_filter[ $name ] ) ) {
			continue;
		}
		foreach ( array_keys( $wp_filter[ $name ]->callbacks ) as $priority ) {
			foreach ( $wp_filter[ $name ]->callbacks[ $priority ] ?? array() as $entry ) {
				$params = 'all' === $name ? array( $hook ) : array();
				foreach ( array_keys( $args ) as $index ) {
					$params[] = &$args[ $index ];
				}
				$value = call_user_func_array( $entry['function'], array_slice( $params, 0, $entry['accepted_args'] ) );
				if ( 'all' !== $name ) {
					$args[0] = $value;
				}
			}
		}
	}
	return $args[0] ?? null;
}
function do_action( ...$args ) {
	apply_filters( ...$args );
}
function wp_normalize_path( $path ) {
	return str_replace( '\\', '/', $path );
}
function trailingslashit( $path ) {
	return rtrim( $path, '/' ) . '/';
}
function get_theme_root() {
	return WP_CONTENT_DIR . '/themes';
}
function get_stylesheet() {
	return 'fixture-theme';
}
function sanitize_key( $key ) {
	return preg_replace( '/[^a-z0-9_\-]/', '', strtolower( $key ) );
}
function wp_parse_url( $url ) {
	return parse_url( $url );
}
function is_wp_error() {
	return false;
}
function wp_remote_retrieve_response_code( $response ) {
	return $response['code'];
}

register_shutdown_function( 'do_action', 'shutdown' );
foreach ( glob( WPMU_PLUGIN_DIR . '/*.php' ) as $file ) {
	require $file;
}
do_action( 'muplugins_loaded' );
$plugin = WP_PLUGIN_DIR . '/slow-plugin/slow-plugin.php';
require $plugin;
do_action( 'plugin_loaded', $plugin );
do_action( 'plugins_loaded' );
do_action( 'setup_theme' );
usleep( 5000 );
do_action( 'after_setup_theme' );
do_action( 'init' );
if ( false === apply_filters( 'pre_http_request', false, array(), '' ) ) {
	do_action( 'http_api_debug', array( 'code' => 204 ), 'response', 'Fixture', array( 'method' => 'POST' ), 'https://user:pass@api.example.com/check?token=private' );
}

switch ( strtok( $_SERVER['REQUEST_URI'], '?' ) ) {
	case '/rest':
		$handler = array( 'callback' => 'slow_plugin_rest' );
		apply_filters( 'rest_request_before_callbacks', null, $handler, new WP_REST_Request() );
		slow_plugin_rest();
		apply_filters( 'rest_request_after_callbacks', null, $handler, new WP_REST_Request() );
		break;
	case '/wp-admin/admin-ajax.php':
		do_action( 'wp_ajax_' . $_REQUEST['action'] );
		break;
	case '/block':
		$block = apply_filters( 'register_block_type_args', array( 'render_callback' => 'slow_plugin_block' ), 'fixture/block' );
		echo call_user_func( $block['render_callback'], array() );
		break;
	case '/throw':
		try {
			do_action( 'slow_plugin_throw' );
		} catch ( Exception $error ) {
			echo 'caught';
		}
		do_action( 'slow_plugin_after' );
		break;
}
$counted = array( 1 );
apply_filters( 'by_reference', $counted );
