<?php
/**
 * Plugin Name: Fixture Dependency
 */
register_activation_hook(
	__FILE__,
	function () {
		update_option( 'fixture_dependency_activated', 1 );
	}
);
add_action(
	'plugins_loaded',
	function () {
		$GLOBALS['fixture_dependency_loaded'] = (bool) get_option( 'fixture_dependency_activated' );
	}
);

function fixture_dependency_ready() {
	return ! empty( $GLOBALS['fixture_dependency_loaded'] );
}
