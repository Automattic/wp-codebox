<?php
/**
 * Read-only product site viewer for sandboxed agent runs.
 *
 * When an agent task declares `product_site`, the host boots that site beside
 * the agent runtime and registers the `client/product_page_view` host tool.
 * This executor exposes the matching `product_page_view` Agents API tool to the
 * sandbox agent and forwards each call to the host over post_message_to_js.
 * The host loads the page in Chromium with GET navigation only; no form
 * submission or credentials beyond the caller-declared role ever reach it.
 *
 * @package WPCodebox
 */

defined( 'ABSPATH' ) || exit;

/**
 * Projects the host product page viewer into an Agents API runtime tool.
 */
final class WP_Codebox_Product_Site_Executor {

	public const TARGET_ID      = 'wp-codebox/product-site';
	public const SOURCE_SLUG    = 'client';
	public const TOOL_NAME      = 'product_page_view';
	public const HOST_TOOL      = 'client/product_page_view';
	public const MESSAGE_SCHEMA = 'wp-codebox/php-host-tool-call/v1';
	public const RESULT_SCHEMA  = 'wp-codebox/host-tool-result/v1';

	private const MAX_PATH_CHARS = 2048;

	/**
	 * Trusted product site context derived from the runtime package input.
	 *
	 * @param array<string,mixed> $input Runtime package workflow input.
	 * @return array<string,mixed> Empty when no product site was declared.
	 */
	public static function context_from_input( array $input ): array {
		$site = is_array( $input['product_site'] ?? null ) ? $input['product_site'] : array();
		if ( empty( $site['enabled'] ) ) {
			return array();
		}
		$start_url = is_string( $site['start_url'] ?? null ) && '' !== $site['start_url'] ? $site['start_url'] : '/';
		$context   = array(
			'product_site' => true,
			'start_url'    => $start_url,
		);
		if ( is_string( $site['login_role'] ?? null ) && '' !== $site['login_role'] ) {
			$context['login_role'] = $site['login_role'];
		}

		return $context;
	}

	/**
	 * Declarations for the product page viewer; empty unless a product site is set.
	 *
	 * @param array<string,mixed> $context Trusted context from context_from_input().
	 * @return array<string,array<string,mixed>>
	 */
	public static function tool_declarations( array $context ): array {
		if ( empty( $context['product_site'] ) ) {
			return array();
		}
		$start_url   = (string) ( $context['start_url'] ?? '/' );
		$description = 'Load a page of the running product site in a real browser (read-only, GET only) and return its title, visible text, heading outline, interactive elements (links, buttons, form labels), and the artifact path of a staged screenshot. Start at ' . $start_url . '.';
		if ( ! empty( $context['login_role'] ) ) {
			$description .= ' Pages are viewed logged in as a ' . (string) $context['login_role'] . ' user.';
		}

		return array(
			self::TOOL_NAME => array(
				'name'        => self::TOOL_NAME,
				'source'      => self::SOURCE_SLUG,
				'description' => $description,
				'parameters'  => array(
					'type'       => 'object',
					'required'   => array( 'path' ),
					'properties' => array(
						'path' => array(
							'type'        => 'string',
							'description' => 'Site-relative path such as / or /wp-admin/options-general.php?page=example. Full URLs and other sites are rejected.',
						),
					),
				),
				'executor'    => 'client',
				'scope'       => 'run',
				'runtime'     => self::runtime_metadata(),
			),
		);
	}

	/**
	 * Executor bound to the trusted context for one run.
	 *
	 * @param array<string,mixed> $context Trusted context from context_from_input().
	 */
	public static function executor_for_context( array $context ): \AgentsAPI\AI\Tools\WP_Agent_Tool_Executor {
		return new class( $context ) implements \AgentsAPI\AI\Tools\WP_Agent_Tool_Executor {
			/** @param array<string,mixed> $context */
			public function __construct( private array $context ) {}

			/** @param array<string,mixed> $tool_call @param array<string,mixed> $tool_definition @param array<string,mixed> $context @return array<string,mixed> */
			public function executeWP_Agent_Tool_Call( array $tool_call, array $tool_definition, array $context = array() ): array {
				unset( $context );
				return WP_Codebox_Product_Site_Executor::execute( $tool_call, $tool_definition, $this->context );
			}
		};
	}

	/**
	 * Execute one product_page_view call.
	 *
	 * @param array<string,mixed> $tool_call       Tool call.
	 * @param array<string,mixed> $tool_definition Tool declaration.
	 * @param array<string,mixed> $context         Trusted context.
	 * @param callable|null       $transport       Test seam; defaults to post_message_to_js.
	 * @return array<string,mixed>
	 */
	public static function execute( array $tool_call, array $tool_definition, array $context, ?callable $transport = null ): array {
		$tool_name = (string) ( $tool_call['tool_name'] ?? $tool_definition['name'] ?? self::TOOL_NAME );
		$base      = str_contains( $tool_name, '/' ) ? substr( $tool_name, strrpos( $tool_name, '/' ) + 1 ) : $tool_name;
		if ( self::TOOL_NAME !== $base ) {
			return self::error( $tool_name, 'unsupported_tool', 'Product site executor does not provide this tool.' );
		}
		if ( empty( $context['product_site'] ) ) {
			return self::error( $tool_name, 'product_site_unavailable', 'No product site was declared for this run.' );
		}
		$parameters = is_array( $tool_call['parameters'] ?? null ) ? $tool_call['parameters'] : array();
		$path       = self::path( $parameters['path'] ?? '' );
		if ( null === $path ) {
			return self::error( $tool_name, 'invalid_path', 'path must be a site-relative path such as /about/.' );
		}

		$transport = $transport ?? ( function_exists( 'post_message_to_js' ) ? 'post_message_to_js' : null );
		if ( null === $transport ) {
			return self::error( $tool_name, 'product_site_unavailable', 'The product site bridge is unavailable in this runtime.' );
		}
		$message  = array(
			'schema' => self::MESSAGE_SCHEMA,
			'tool'   => self::HOST_TOOL,
			'input'  => array( 'path' => $path ),
		);
		$encoded  = function_exists( 'wp_json_encode' ) ? wp_json_encode( $message, JSON_UNESCAPED_SLASHES ) : json_encode( $message, JSON_UNESCAPED_SLASHES );
		$response = json_decode( (string) call_user_func( $transport, (string) $encoded ), true );
		if ( ! is_array( $response ) || self::RESULT_SCHEMA !== ( $response['schema'] ?? null ) ) {
			return self::error( $tool_name, 'product_site_bridge_error', 'The product site returned a malformed response.' );
		}
		if ( 'ok' !== ( $response['status'] ?? null ) || ! is_array( $response['output'] ?? null ) ) {
			$error = is_array( $response['error'] ?? null ) ? $response['error'] : array();
			return self::error( $tool_name, (string) ( $error['code'] ?? 'product_site_error' ), (string) ( $error['message'] ?? 'The product page could not be loaded.' ) );
		}

		return array(
			'success'   => true,
			'tool_name' => $tool_name,
			'result'    => $response['output'],
			'runtime'   => self::runtime_metadata(),
		);
	}

	/** @return string|null Normalized site-relative path, or null when the value is not one. */
	private static function path( mixed $value ): ?string {
		if ( ! is_string( $value ) ) {
			return null;
		}
		$path = trim( $value );
		if ( '' === $path ) {
			return '/';
		}
		if ( strlen( $path ) > self::MAX_PATH_CHARS || 1 === preg_match( '/[\x00-\x1f\x7f\\\\]/', $path ) || 1 === preg_match( '/^[a-z][a-z0-9+.-]*:/i', $path ) || str_starts_with( $path, '//' ) ) {
			return null;
		}

		return str_starts_with( $path, '/' ) ? $path : '/' . $path;
	}

	/** @return array<string,mixed> */
	private static function runtime_metadata(): array {
		return array(
			'executor_target'      => self::TARGET_ID,
			'capability'           => 'product-site.read',
			'side_effects'         => array(),
			'side_effect_boundary' => 'wp-codebox-product-site',
		);
	}

	/** @return array<string,mixed> */
	private static function error( string $tool_name, string $type, string $message ): array {
		return array(
			'success'    => false,
			'tool_name'  => $tool_name,
			'error'      => $message,
			'error_type' => $type,
			'runtime'    => self::runtime_metadata(),
		);
	}
}
