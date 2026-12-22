<?php
/**
 * Standalone WP Codebox runtime package executor.
 *
 * @package WPCodebox
 */

defined( 'ABSPATH' ) || exit;

require_once __DIR__ . '/class-wp-codebox-product-site-executor.php';

/**
 * Executes runtime packages through the local WordPress ability surface.
 */
final class WP_Codebox_Runtime_Package_Executor {

	private const PROVIDER_ID = 'codebox-runtime-package';

	public static function register_runtime_provider(): void {
		if ( ! class_exists( 'WP_Codebox_Runtime_Provider_Registry' ) ) {
			return;
		}

		WP_Codebox_Runtime_Provider_Registry::register(
			self::PROVIDER_ID,
			array( new self(), 'run' ),
			array(
				'label'        => 'WP Codebox runtime package executor',
				'kind'         => 'ability-executor',
				'public_id'    => 'codebox-runtime-package',
				'public_label' => 'WP Codebox runtime package executor',
				'public_kind'  => 'runtime-profile',
				'capabilities' => array( 'codebox.runtime-package' ),
				'default'      => true,
			)
		);
	}

	/** @param array<string,mixed> $task Runtime package task. @return array<string,mixed>|WP_Error */
	public function run( array $task ): array|WP_Error {
		$imports = $this->import_package_bundle( $task );
		if ( is_wp_error( $imports ) ) {
			return $imports;
		}

		$agent_slug = $this->imported_agent_slug( $task, $imports );
		if ( is_wp_error( $agent_slug ) ) {
			return $agent_slug;
		}
		$input = is_array( $task['input'] ?? null ) ? $task['input'] : array();
		$requested_agent = $this->string_value( $input['agent'] ?? '' );
		if ( '' !== $requested_agent && ! hash_equals( $agent_slug, $requested_agent ) ) {
			return new WP_Error( 'wp_codebox_runtime_package_agent_identity_mismatch', 'Runtime package execution must use the agent identity verified during import.', array( 'status' => 400 ) );
		}
		$input['agent'] = $agent_slug;
		$task['input']  = $input;

		$result = $this->execute_workflow( $task );
		if ( is_wp_error( $result ) ) {
			return $result;
		}

		return $this->result_with_artifact_validation( $result, $task, $imports );
	}

	/** @param array<string,mixed> $task Runtime package task. @return array<int,array<string,mixed>>|WP_Error */
	private function import_package_bundle( array $task ): array|WP_Error {
		$package = is_array( $task['package'] ?? null ) ? $task['package'] : array();
		$source  = $this->string_value( $package['source'] ?? '' );
		$slug    = $this->string_value( $package['slug'] ?? '' );
		$external_source = is_array( $package['external_source'] ?? null ) ? $package['external_source'] : array();
		$expected_digest = $this->string_value( $external_source['digest'] ?? '' );
		if ( ! empty( $package['bootstrap_imported'] ) ) {
			$bootstrap = is_array( $GLOBALS['wp_codebox_private_runtime_package_import'] ?? null ) ? $GLOBALS['wp_codebox_private_runtime_package_import'] : array();
			if ( ! hash_equals( $expected_digest, $this->string_value( $bootstrap['digest'] ?? '' ) ) || ! is_array( $bootstrap['imports'] ?? null ) || '' === $this->string_value( $bootstrap['identity']['slug'] ?? '' ) ) {
				return new WP_Error( 'wp_codebox_runtime_package_bootstrap_missing', 'Private runtime package import did not complete before agent availability.', array( 'status' => 400 ) );
			}
			return $bootstrap['imports'];
		}
		if ( '' === $source ) {
			return new WP_Error( 'wp_codebox_runtime_package_source_missing', 'Runtime package execution requires package.source.', array( 'status' => 400 ) );
		}
		if ( ! is_readable( $source ) || ! str_ends_with( $source, '.agent.json' ) ) {
			return new WP_Error( 'wp_codebox_runtime_package_native_agent_missing', 'Runtime package source must identify one standalone .agent.json file.', array( 'status' => 400 ) );
		}
		if ( '' !== $expected_digest && ! hash_equals( $expected_digest, 'sha256-bytes-v1:' . hash_file( 'sha256', $source ) ) ) {
			return new WP_Error( 'wp_codebox_runtime_package_digest_mismatch', 'Runtime package content changed after staging and before import.', array( 'status' => 400 ) );
		}

		$bundle_spec = array_filter(
			array(
				'source'      => $source,
				'slug'        => $slug,
				'on_conflict' => 'upgrade',
			),
			static fn( mixed $value ): bool => '' !== $value
		);

		$imports = $this->import_runtime_bundles( array( $bundle_spec ) );
		if ( is_wp_error( $imports ) ) {
			return $imports;
		}
		$failed  = array_values( array_filter( $imports, static fn( mixed $import ): bool => is_array( $import ) && empty( $import['success'] ) ) );
		if ( ! empty( $failed ) ) {
			return new WP_Error( 'wp_codebox_runtime_package_import_failed', 'Runtime package bundle import failed.', array( 'status' => 500, 'agent_bundle_imports' => $failed ) );
		}

		return $imports;
	}

	/** @param array<int,array<string,mixed>> $bundle_specs Runtime bundle specs. @return array<int,array<string,mixed>>|WP_Error */
	private function import_runtime_bundles( array $bundle_specs ): array|WP_Error {
		if ( ! function_exists( 'wp_agent_import_runtime_bundles' ) ) {
			return new WP_Error( 'wp_codebox_runtime_package_importer_unavailable', 'Canonical wp_agent_import_runtime_bundles() is unavailable.', array( 'status' => 500 ) );
		}
		$result = wp_agent_import_runtime_bundles( $bundle_specs, array( 'owner_id' => $this->owner_id() ) );
		return is_array( $result ) ? $result : new WP_Error( 'wp_codebox_runtime_package_importer_invalid_result', 'Canonical wp_agent_import_runtime_bundles() returned an invalid result.', array( 'status' => 500 ) );
	}

	/** @param array<string,mixed> $task Runtime package task. @return array<string,mixed>|WP_Error */
	private function execute_workflow( array $task ): array|WP_Error {
		$ability = 'agents/chat';
		$input   = is_array( $task['input'] ?? null ) ? $task['input'] : array();
		$package = is_array( $task['package'] ?? null ) ? $task['package'] : array();
		if ( ! isset( $input['message'] ) ) {
			$input['message'] = $this->string_value( $input['prompt'] ?? '' );
		}
		$input['runtime_package_task'] = $task;
		$input['run_id']               = $this->runtime_run_id( $input );
		$turn_limit                     = $this->resolve_turn_limit( $input );
		if ( null !== $turn_limit['max_turns'] ) {
			// agents/chat resolves input.max_turns before the agent default config,
			// so an explicit caller limit always overrides the package default.
			$input['max_turns'] = $turn_limit['max_turns'];
		}
		$workspace_context              = $this->sandbox_workspace_context( $input );
		$product_site_context           = WP_Codebox_Product_Site_Executor::context_from_input( $input );
		$ability_object = function_exists( 'wp_get_ability' ) ? wp_get_ability( $ability ) : null;
		if ( ! is_object( $ability_object ) || ! method_exists( $ability_object, 'execute' ) ) {
			return new WP_Error( 'wp_codebox_runtime_package_workflow_unavailable', 'Runtime package workflow ability is unavailable.', array( 'status' => 500, 'ability' => $ability ) );
		}

		$runtime_tool_declarations = static function ( array $declarations, $agent, array $runtime_context ) use ( $input, $workspace_context, $product_site_context ): array {
			if ( ! $agent instanceof \WP_Agent || ! hash_equals( (string) $input['agent'], (string) $runtime_context['agent_slug'] ) || ! hash_equals( (string) $input['run_id'], (string) $runtime_context['run_id'] ) ) {
				return $declarations;
			}
			// product_page_view exists only when the caller declared a product site.
			return array_merge(
				$declarations,
				WP_Codebox_Sandbox_Workspace_Executor::tool_declarations_for_enabled_tools( $agent->get_default_config(), $workspace_context ),
				WP_Codebox_Product_Site_Executor::tool_declarations( $product_site_context )
			);
		};
		$tool_executors = static function ( array $executors, array $runtime_context ) use ( $input, $workspace_context, $product_site_context ): array {
			if ( ! hash_equals( (string) $input['agent'], (string) ( $runtime_context['agent_slug'] ?? '' ) ) || ! hash_equals( (string) $input['run_id'], (string) ( $runtime_context['run_id'] ?? '' ) ) ) {
				return $executors;
			}
			$executors[ WP_Codebox_Sandbox_Workspace_Executor::TARGET_ID ] = WP_Codebox_Sandbox_Workspace_Executor::executor_for_context( $workspace_context );
			if ( ! empty( $product_site_context ) ) {
				$executors[ WP_Codebox_Product_Site_Executor::TARGET_ID ] = WP_Codebox_Product_Site_Executor::executor_for_context( $product_site_context );
			}
			return $executors;
		};
		// This run's resolved limit may exceed the agent default; other runs keep theirs.
		$runtime_override = static function ( bool $permitted, string $field, array $chat_input ) use ( $input, $turn_limit ): bool {
			if ( 'max_turns' !== $field || null === $turn_limit['max_turns'] || (string) $input['run_id'] !== (string) ( $chat_input['run_id'] ?? '' ) ) {
				return $permitted;
			}
			return true;
		};
		$filters_available = function_exists( 'add_filter' ) && function_exists( 'remove_filter' );
		if ( $filters_available ) {
			add_filter( 'agents_api_runtime_tool_declarations', $runtime_tool_declarations, 20, 3 );
			add_filter( 'agents_api_tool_executors', $tool_executors, 20, 2 );
			add_filter( 'agents_chat_runtime_override_permission', $runtime_override, 20, 3 );
		}
		WP_Codebox_Sandbox_Workspace_Executor::reset_mutation_ledger();
		try {
			$result = $ability_object->execute( $input );
		} finally {
			if ( $filters_available ) {
				remove_filter( 'agents_api_runtime_tool_declarations', $runtime_tool_declarations, 20 );
				remove_filter( 'agents_api_tool_executors', $tool_executors, 20 );
				remove_filter( 'agents_chat_runtime_override_permission', $runtime_override, 20 );
			}
		}
		if ( is_wp_error( $result ) ) {
			return $result;
		}
		if ( ! is_array( $result ) ) {
			return new WP_Error( 'wp_codebox_runtime_package_workflow_invalid_result', 'Runtime package workflow returned an invalid result.', array( 'status' => 500, 'ability' => $ability ) );
		}

		$result['metadata'] = array_merge(
			is_array( $result['metadata'] ?? null ) ? $result['metadata'] : array(),
			array(
				'workflow_ability'            => $ability,
				'workflow_id'                 => $ability,
				// Content-free write-attempt ledger so hosts can tell a lost
				// sandbox write from a rejected or never-attempted one.
				'sandbox_workspace_mutations' => WP_Codebox_Sandbox_Workspace_Executor::mutation_ledger(),
			)
		);

		return $this->result_with_turn_limit( $result, $turn_limit );
	}

	/**
	 * Resolves the effective agent-loop turn limit for a runtime package run.
	 *
	 * An explicit positive caller `max_turns` wins. Otherwise the imported
	 * package's `meta.default_max_turns` applies. When neither is declared the
	 * agents/chat handler default is left in place.
	 *
	 * @param array<string,mixed> $input Workflow input.
	 * @return array{max_turns:int|null,source:string}
	 */
	private function resolve_turn_limit( array $input ): array {
		$caller = $this->positive_int( $input['max_turns'] ?? null );
		if ( null !== $caller ) {
			return array( 'max_turns' => $caller, 'source' => 'caller' );
		}
		$agent = function_exists( 'wp_get_agent' ) ? wp_get_agent( (string) ( $input['agent'] ?? '' ) ) : null;
		$meta  = is_object( $agent ) && method_exists( $agent, 'get_meta' ) ? $agent->get_meta() : array();
		$package_default = $this->positive_int( is_array( $meta ) ? ( $meta['default_max_turns'] ?? null ) : null );
		if ( null !== $package_default ) {
			return array( 'max_turns' => $package_default, 'source' => 'package_default' );
		}

		return array( 'max_turns' => null, 'source' => 'runtime_default' );
	}

	/**
	 * Records whether the agent loop stopped at its turn cap without a final answer.
	 *
	 * The Agents API loop ends a synthesized max_turns budget silently and still
	 * reports `completed: true`, so the cap is detected here: the loop ran every
	 * allowed turn and the final turn was still issuing tool calls (the model
	 * never got a turn to answer). An explicit `max_turns` stop reason is honored
	 * as well. A reached cap becomes a canonical `max_turns` terminal result.
	 *
	 * @param array<string,mixed>                   $result     Workflow result.
	 * @param array{max_turns:int|null,source:string} $turn_limit Resolved turn limit.
	 * @return array<string,mixed>
	 */
	private function result_with_turn_limit( array $result, array $turn_limit ): array {
		$metadata   = is_array( $result['metadata'] ?? null ) ? $result['metadata'] : array();
		$agents_api = is_array( $metadata['agents_api'] ?? null ) ? $metadata['agents_api'] : array();
		$outcome    = is_array( $agents_api['run_outcome'] ?? null ) ? $agents_api['run_outcome'] : array();
		$turn_count = $this->positive_int( $agents_api['turn_count'] ?? null );
		$max_turns  = $turn_limit['max_turns'];
		$calls      = is_array( $agents_api['tool_observability']['calls'] ?? null ) ? $agents_api['tool_observability']['calls'] : array();
		$final_turn_tool_calls = 0;
		foreach ( $calls as $call ) {
			if ( is_array( $call ) && null !== $turn_count && (int) ( $call['turn'] ?? 0 ) === $turn_count ) {
				++$final_turn_tool_calls;
			}
		}
		$explicit_stop = 'max_turns' === (string) ( $outcome['stop_reason'] ?? '' );
		$cap_exhausted = null !== $max_turns && null !== $turn_count && $turn_count >= $max_turns && $final_turn_tool_calls > 0;
		$reached       = $explicit_stop || $cap_exhausted;

		$result['metadata'] = array_merge(
			$metadata,
			array(
				'turn_limit' => array(
					'schema'                => 'wp-codebox/agent-turn-limit/v1',
					'max_turns'             => $max_turns,
					'source'                => $turn_limit['source'],
					'turn_count'            => $turn_count,
					'final_turn_tool_calls' => $final_turn_tool_calls,
					'max_turns_reached'     => $reached,
				),
			)
		);
		if ( ! $reached ) {
			return $result;
		}

		$diagnostics               = is_array( $result['diagnostics'] ?? null ) ? $result['diagnostics'] : array();
		$diagnostics[]             = array(
			'schema'   => 'wp-codebox/runtime-package-diagnostic/v1',
			'code'     => 'max_turns_exceeded',
			'message'  => null !== $max_turns
				? sprintf( 'The agent reached its %d-turn limit before producing a final answer.', $max_turns )
				: 'The agent reached its turn limit before producing a final answer.',
			'severity' => 'error',
			'path'     => 'workflow',
		);
		$result['diagnostics']     = $diagnostics;
		$result['success']         = false;
		$result['terminal_result'] = array(
			'schema'                 => 'wp-codebox/agent-terminal-result/v1',
			'terminal'               => true,
			'status'                 => 'max_turns',
			'success'                => false,
			'failure_classification' => 'max_turns',
			'max_turns'              => array_filter(
				array(
					'reached' => true,
					'current' => $turn_count,
					'max'     => $max_turns,
				),
				static fn( mixed $value ): bool => null !== $value
			),
		);

		return $result;
	}

	private function positive_int( mixed $value ): ?int {
		if ( is_int( $value ) || ( is_string( $value ) && ctype_digit( trim( $value ) ) ) || ( is_float( $value ) && floor( $value ) === $value ) ) {
			$int = (int) $value;
			return $int > 0 ? $int : null;
		}

		return null;
	}

	/** @param array<string,mixed> $input @return array<string,mixed> */
	private function sandbox_workspace_context( array $input ): array {
		$policy = is_array( $input['runner_workspace_policy'] ?? null ) ? $input['runner_workspace_policy'] : array();
		$paths  = is_array( $policy['writable_paths'] ?? null ) ? $policy['writable_paths'] : array();
		return array( 'workspace_root' => '/workspace', 'writable_paths' => $paths );
	}

	/** @param array<string,mixed> $input */
	private function runtime_run_id( array $input ): string {
		$run_id = $this->string_value( $input['run_id'] ?? '' );
		return '' !== $run_id ? $run_id : 'wp-codebox-runtime-' . ( function_exists( 'wp_generate_uuid4' ) ? wp_generate_uuid4() : uniqid( '', true ) );
	}

	/** @param array<string,mixed> $task Runtime package task. @param array<int,array<string,mixed>> $imports Import results. @return string|WP_Error */
	private function imported_agent_slug( array $task, array $imports ): string|WP_Error {
		$package = is_array( $task['package'] ?? null ) ? $task['package'] : array();
		$imported_slugs = array_values( array_unique( array_filter( array_map( static fn( mixed $import ): string => is_array( $import ) && ! empty( $import['success'] ) ? trim( (string) ( $import['agent_slug'] ?? '' ) ) : '', $imports ) ) ) );
		if ( 1 !== count( $imports ) || 1 !== count( $imported_slugs ) ) {
			return new WP_Error( 'wp_codebox_runtime_package_imported_agent_unresolved', 'Runtime package import must resolve exactly one agent identity.', array( 'status' => 400 ) );
		}
		$slug = $imported_slugs[0];
		if ( ! hash_equals( $slug, $this->string_value( $package['slug'] ?? '' ) ) || ! function_exists( 'wp_get_agent' ) || ! wp_get_agent( $slug ) ) {
			return new WP_Error( 'wp_codebox_runtime_package_imported_agent_unresolved', 'The imported runtime package agent identity did not resolve exactly.', array( 'status' => 400 ) );
		}
		if ( empty( $package['bootstrap_imported'] ) ) {
			return $slug;
		}
		$bootstrap = is_array( $GLOBALS['wp_codebox_private_runtime_package_import'] ?? null ) ? $GLOBALS['wp_codebox_private_runtime_package_import'] : array();
		if ( ! hash_equals( $slug, $this->string_value( $bootstrap['identity']['slug'] ?? '' ) ) ) {
			return new WP_Error( 'wp_codebox_runtime_package_imported_agent_unresolved', 'The imported runtime package agent identity did not resolve exactly.', array( 'status' => 400 ) );
		}

		return $slug;
	}


	/** @param array<string,mixed> $result Workflow result. @param array<string,mixed> $task Runtime package task. @param array<int,array<string,mixed>> $imports Import results. @return array<string,mixed> */
	private function result_with_artifact_validation( array $result, array $task, array $imports ): array {
		$artifacts   = $this->result_artifacts( $result );
		$diagnostics = is_array( $result['diagnostics'] ?? null ) ? $result['diagnostics'] : array();
		$names       = array_values( array_filter( array_map( static fn( mixed $artifact ): string => is_array( $artifact ) ? (string) ( $artifact['name'] ?? '' ) : '', $artifacts ) ) );

		foreach ( is_array( $task['required_artifacts'] ?? null ) ? $task['required_artifacts'] : array() as $required ) {
			$required = (string) $required;
			if ( '' !== $required && ! in_array( $required, $names, true ) ) {
				$diagnostics[] = array(
					'schema'   => 'wp-codebox/runtime-package-diagnostic/v1',
					'code'     => 'runtime_package_required_artifact_missing',
					'message'  => 'Runtime package result is missing required artifact: ' . $required . '.',
					'severity' => 'error',
					'path'     => 'artifacts',
				);
			}
		}

		$result['diagnostics'] = $diagnostics;
		$result['artifacts']   = $artifacts;
		$result['success']     = false === ( $result['success'] ?? true ) ? false : empty( array_filter( $diagnostics, static fn( mixed $diagnostic ): bool => is_array( $diagnostic ) && 'error' === (string) ( $diagnostic['severity'] ?? '' ) ) );
		$result['metadata']    = array_merge( is_array( $result['metadata'] ?? null ) ? $result['metadata'] : array(), array( 'agent_bundle_imports' => $imports ) );

		return $result;
	}

	/** @param array<string,mixed> $result Workflow result. @return array<int,array<string,mixed>> */
	private function result_artifacts( array $result ): array {
		$artifacts = is_array( $result['artifacts'] ?? null ) ? $result['artifacts'] : array();
		foreach ( is_array( $result['typed_artifacts'] ?? null ) ? $result['typed_artifacts'] : array() as $typed_artifact ) {
			if ( ! is_array( $typed_artifact ) ) {
				continue;
			}
			$artifacts[] = array_filter(
				array(
					'name'          => $this->string_value( $typed_artifact['output_key'] ?? $typed_artifact['name'] ?? '' ),
					'type'          => 'typed_artifact',
					'payloadSchema' => $typed_artifact['schema'] ?? null,
					'payload'       => $typed_artifact['payload'] ?? null,
				),
				static fn( mixed $value ): bool => null !== $value && '' !== $value
			);
		}

		return array_values( array_filter( $artifacts, 'is_array' ) );
	}

	private function owner_id(): int {
		return function_exists( 'get_current_user_id' ) ? max( 1, (int) get_current_user_id() ) : 1;
	}

	private function string_value( mixed $value ): string {
		return is_scalar( $value ) ? trim( (string) $value ) : '';
	}
}
