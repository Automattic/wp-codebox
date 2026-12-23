<?php
usleep( 20000 );
add_action( 'init', 'slow_plugin_init' );
add_action( 'init', 'slow_plugin_remover', 5 );
add_action( 'init', 'slow_plugin_removed', 20 );
add_action( 'slow_plugin_throw', 'slow_plugin_throws' );
add_action( 'slow_plugin_after', 'slow_plugin_after' );
add_action( 'wp_ajax_slow', 'slow_plugin_ajax' );
add_action( 'by_reference', 'slow_plugin_by_reference' );

function slow_plugin_init() {
	usleep( 40000 );
	do_action( 'slow_plugin_nested' );
}
function slow_plugin_remover() {
	remove_action( 'init', 'slow_plugin_removed', 20 );
}
function slow_plugin_removed() {
	header( 'X-Removed-Callback: ran' );
}
function slow_plugin_rest() {
	usleep( 30000 );
	foreach ( array( "it\\'s", 'two', 'three' ) as $value ) {
		$GLOBALS['wpdb']->query( "SELECT * FROM wp_options WHERE option_name = 'private-$value' AND id IN (1, 2)" );
	}
}
function slow_plugin_block() {
	usleep( 30000 );
	return 'block output';
}
function slow_plugin_ajax() {
	usleep( 30000 );
	exit( 'ajax output' );
}
function slow_plugin_throws() {
	usleep( 400000 );
	throw new Exception( 'fixture' );
}
function slow_plugin_after() {
	usleep( 10000 );
}
function slow_plugin_by_reference( &$value ) {
	return $value;
}
