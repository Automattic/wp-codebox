<?php
add_action(
	'after_setup_theme',
	function () {
		$GLOBALS['fixture_theme_events'][] = 'after_setup_theme';
		$GLOBALS['fixture_theme_dependency_ready'] = function_exists( 'fixture_dependency_ready' ) && fixture_dependency_ready();
		add_theme_support( 'post-thumbnails' );
	}
);
add_action(
	'init',
	function () {
		$GLOBALS['fixture_theme_events'][] = 'init';
	}
);
