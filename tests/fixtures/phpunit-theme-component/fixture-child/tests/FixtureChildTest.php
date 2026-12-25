<?php
class FixtureChildTest extends WP_UnitTestCase {
	public function test_child_and_parent_are_active() {
		$this->assertSame( 'fixture-child', get_stylesheet() );
		$this->assertSame( 'fixture-theme', get_template() );
		$this->assertSame( dirname( __DIR__ ), get_stylesheet_directory() );
		$this->assertSame( WP_CONTENT_DIR . '/themes/fixture-theme', get_template_directory() );
		$this->assertSame( array( 'child-functions', 'functions', 'after_setup_theme', 'init' ), $GLOBALS['fixture_theme_events'] );
	}

	public function test_parent_template_part_renders() {
		ob_start();
		get_template_part( 'template-parts/greeting', null, array( 'name' => 'Child' ) );
		$this->assertSame( '<p class="greeting">Hello, Child</p>', trim( ob_get_clean() ) );
	}

	public function test_new_network_sites_use_the_child_theme() {
		$this->assertTrue( is_multisite() );
		$site_id = self::factory()->blog->create();
		$allowed = WP_Theme::get_allowed( $site_id );
		switch_to_blog( $site_id );
		$active = array( get_stylesheet(), get_template() );
		restore_current_blog();
		$this->assertSame( array( 'fixture-child', 'fixture-theme' ), $active );
		$this->assertArrayHasKey( 'fixture-child', $allowed );
		$this->assertArrayHasKey( 'fixture-theme', $allowed );
	}
}
