<?php
/**
 * Deterministic contract test for the product_page_view executor.
 *
 * Proves the tool is only declared when a product site is set, that only
 * site-relative paths cross the post_message_to_js bridge, and that host tool
 * results are projected back to the agent unchanged.
 */

declare(strict_types=1);

namespace AgentsAPI\AI\Tools {
	interface WP_Agent_Tool_Executor {
		/** @param array<string,mixed> $tool_call @param array<string,mixed> $tool_definition @param array<string,mixed> $context @return array<string,mixed> */
		public function executeWP_Agent_Tool_Call( array $tool_call, array $tool_definition, array $context = array() ): array;
	}
}

namespace {
	error_reporting( E_ALL );
	define( 'ABSPATH', __DIR__ . '/' );

	require_once __DIR__ . '/../packages/wordpress-plugin/src/class-wp-codebox-product-site-executor.php';

	function product_site_assert( bool $condition, string $message ): void {
		if ( ! $condition ) {
			fwrite( STDERR, "FAIL: {$message}\n" );
			exit( 1 );
		}
	}

	// Absent product_site: no declaration, no executor context.
	product_site_assert( array() === WP_Codebox_Product_Site_Executor::context_from_input( array() ), 'absent product_site yields no context' );
	product_site_assert( array() === WP_Codebox_Product_Site_Executor::tool_declarations( array() ), 'absent product_site declares no tool' );

	$context = WP_Codebox_Product_Site_Executor::context_from_input( array( 'product_site' => array( 'enabled' => true, 'start_url' => '/shop/', 'login_role' => 'subscriber' ) ) );
	$declarations = WP_Codebox_Product_Site_Executor::tool_declarations( $context );
	product_site_assert( isset( $declarations['product_page_view'] ), 'product_page_view is declared' );
	product_site_assert( 'wp-codebox/product-site' === $declarations['product_page_view']['runtime']['executor_target'], 'declaration targets the product site executor' );
	product_site_assert( str_contains( $declarations['product_page_view']['description'], '/shop/' ), 'description names the start URL' );
	product_site_assert( array( 'path' ) === $declarations['product_page_view']['parameters']['required'], 'path is required' );

	$messages  = array();
	$transport = static function ( string $message ) use ( &$messages ): string {
		$messages[] = json_decode( $message, true );
		return (string) json_encode(
			array(
				'schema' => 'wp-codebox/host-tool-result/v1',
				'status' => 'ok',
				'output' => array( 'schema' => 'wp-codebox/product-page-view/v1', 'path' => '/shop/', 'title' => 'Shop', 'text' => 'Real page text' ),
			)
		);
	};
	$call = array( 'tool_name' => 'client/product_page_view', 'parameters' => array( 'path' => 'shop/' ) );
	$result = WP_Codebox_Product_Site_Executor::execute( $call, $declarations['product_page_view'], $context, $transport );
	product_site_assert( true === $result['success'], 'successful call' );
	product_site_assert( 'Real page text' === $result['result']['text'], 'host output reaches the agent' );
	product_site_assert( array( 'schema' => 'wp-codebox/php-host-tool-call/v1', 'tool' => 'client/product_page_view', 'input' => array( 'path' => '/shop/' ) ) === $messages[0], 'bridge message is site-relative' );

	foreach ( array( 'https://example.com/', '//example.com/', "javascript:alert(1)", "/a\nb", 42 ) as $bad ) {
		$rejected = WP_Codebox_Product_Site_Executor::execute( array( 'tool_name' => 'product_page_view', 'parameters' => array( 'path' => $bad ) ), $declarations['product_page_view'], $context, $transport );
		product_site_assert( false === $rejected['success'] && 'invalid_path' === $rejected['error_type'], 'rejects non site-relative path' );
	}
	product_site_assert( 1 === count( $messages ), 'rejected paths never reach the bridge' );

	$unavailable = WP_Codebox_Product_Site_Executor::execute( $call, $declarations['product_page_view'], array(), $transport );
	product_site_assert( 'product_site_unavailable' === $unavailable['error_type'], 'no product site, no call' );

	$host_error = WP_Codebox_Product_Site_Executor::execute(
		$call,
		$declarations['product_page_view'],
		$context,
		static fn(): string => (string) json_encode( array( 'schema' => 'wp-codebox/host-tool-result/v1', 'status' => 'error', 'error' => array( 'code' => 'navigation-failed', 'message' => 'Timed out' ) ) )
	);
	product_site_assert( false === $host_error['success'] && 'navigation-failed' === $host_error['error_type'], 'host errors are surfaced' );

	$malformed = WP_Codebox_Product_Site_Executor::execute( $call, $declarations['product_page_view'], $context, static fn(): string => 'nope' );
	product_site_assert( 'product_site_bridge_error' === $malformed['error_type'], 'malformed responses are rejected' );

	echo "PHP product site executor smoke passed\n";
}
