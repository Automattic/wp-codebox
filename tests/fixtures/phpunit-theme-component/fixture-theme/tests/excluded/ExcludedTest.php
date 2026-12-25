<?php
class ExcludedTest extends WP_UnitTestCase {
	public function test_suite_selection_leaves_this_out() {
		$this->fail( 'The recipe selects the theme suite only.' );
	}
}
