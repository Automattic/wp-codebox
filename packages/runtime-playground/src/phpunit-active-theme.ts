/**
 * Makes a mounted theme the active theme in the PHPUnit database.
 *
 * Runs in the separate test install request, after core's install.php. The PHPUnit
 * request then boots WordPress with the theme already active, so wp-settings.php
 * loads functions.php itself, child theme before parent.
 */
export function phpunitActivateThemePhp(): string {
  return `function pg_activate_theme(string $stylesheet): string {
    global $wp_theme_directories;
    $theme_root = WP_CONTENT_DIR . '/themes';
    // install.php also registers wp-phpunit's own fixture themes. The PHPUnit
    // request does not, so they must not satisfy a parent theme lookup here.
    $wp_theme_directories = array($theme_root);
    wp_clean_themes_cache();
    $theme = wp_get_theme($stylesheet, $theme_root);
    $template = (string) $theme->get_template();
    if ($template !== $stylesheet && !is_file($theme_root . '/' . $template . '/style.css')) {
        throw new RuntimeException('Parent theme "' . $template . '" of child theme "' . $stylesheet . '" is missing; mount it at ' . $theme_root . '/' . $template . '.');
    }
    $errors = $theme->errors();
    if (is_wp_error($errors)) {
        throw new RuntimeException('Theme "' . $stylesheet . '" at ' . $theme_root . '/' . $stylesheet . ' cannot be activated: ' . implode(' ', $errors->get_error_messages()));
    }
    $requirements = function_exists('validate_theme_requirements') ? validate_theme_requirements($stylesheet) : true;
    if (is_wp_error($requirements)) {
        throw new RuntimeException('Theme "' . $stylesheet . '" cannot be activated: ' . wp_strip_all_tags($requirements->get_error_message()));
    }
    switch_theme($stylesheet);
    return $template;
}`
}

/** Helpers for a PHPUnit request that boots WordPress with a theme already active. */
export function phpunitActiveThemeBootPhp(): string {
  return `function pg_assert_active_theme(string $stylesheet): void {
    if (get_stylesheet() !== $stylesheet) {
        throw new RuntimeException('Theme "' . $stylesheet . '" is not the active theme; WordPress loaded "' . get_stylesheet() . '".');
    }
}

function pg_use_theme_on_network(string $stylesheet): void {
    if (!is_multisite()) {
        return;
    }
    $template = get_template();
    WP_Theme::network_enable_theme(array_values(array_unique(array($stylesheet, $template))));
    // Core gives new sites WP_DEFAULT_THEME. Runs right after core's own callback.
    add_action('wp_initialize_site', static function ($site) use ($stylesheet, $template): void {
        switch_to_blog((int) $site->blog_id);
        update_option('template', $template);
        update_option('stylesheet', $stylesheet);
        restore_current_blog();
    }, 10, 1);
}`
}
