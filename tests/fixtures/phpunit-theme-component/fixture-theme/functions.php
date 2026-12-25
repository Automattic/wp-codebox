<?php
$GLOBALS['fixture_theme_events'][] = 'functions';

// Fails unless WordPress already resolves this theme as the active one.
require_once get_template_directory() . '/inc/setup.php';
