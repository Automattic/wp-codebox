<?php
class FixtureThemeTest extends WP_UnitTestCase {
	public function test_theme_is_active() {
		$this->assertSame( 'fixture-theme', get_stylesheet() );
		$this->assertSame( 'fixture-theme', get_template() );
		$this->assertSame( dirname( __DIR__, 2 ), get_template_directory() );
		$this->assertSame( WP_CONTENT_DIR . '/themes/fixture-theme', get_template_directory() );
	}

	public function test_theme_loads_once_in_core_order() {
		$this->assertSame( array( 'functions', 'after_setup_theme', 'init' ), $GLOBALS['fixture_theme_events'] );
		$this->assertSame( 1, did_action( 'after_setup_theme' ) );
		$this->assertTrue( current_theme_supports( 'post-thumbnails' ) );
		$this->assertFalse( wp_installing() );
	}

	public function test_plugin_dependency_is_active_before_the_theme() {
		$this->assertTrue( $GLOBALS['fixture_theme_dependency_ready'] );
	}

	public function test_template_part_renders() {
		ob_start();
		get_template_part( 'template-parts/greeting', null, array( 'name' => 'Fixture' ) );
		$this->assertSame( '<p class="greeting">Hello, Fixture</p>', trim( ob_get_clean() ) );
	}

	/** @group ms-required */
	public function test_theme_is_allowed_and_active_on_network_sites() {
		if ( ! is_multisite() ) {
			$this->assertSame( '0', getenv( 'FIXTURE_MULTISITE' ) );
			return;
		}
		$this->assertSame( '1', getenv( 'FIXTURE_MULTISITE' ) );
		$this->assertArrayHasKey( 'fixture-theme', WP_Theme::get_allowed( get_main_site_id() ) );

		$site_id = self::factory()->blog->create();
		$this->assertArrayHasKey( 'fixture-theme', WP_Theme::get_allowed( $site_id ) );
		switch_to_blog( $site_id );
		$stylesheet = get_stylesheet();
		$template   = get_template();
		restore_current_blog();
		$this->assertSame( array( 'fixture-theme', 'fixture-theme' ), array( $stylesheet, $template ) );
	}
}
