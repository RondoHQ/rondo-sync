<?php
/**
 * Read-only production preflight. Use wp --exec as documented in README.md.
 * Check permission callbacks directly without dispatching a write handler.
 */
if ( ! defined( 'WP_CLI' ) || ! WP_CLI || ! defined( 'REST_REQUEST' ) || ! REST_REQUEST ) {
	exit( 1 );
}

$user = get_user_by( 'login', 'rondo-sync' );
if ( ! $user || $user->roles || ! class_exists( 'Rondo_Sync_Service' ) ) {
	WP_CLI::error( 'Expected a roleless Sync account and service MU plugin.' );
}
wp_set_current_user( $user->ID );
$passwords = WP_Application_Passwords::get_user_application_passwords( $user->ID );
if ( count( $passwords ) !== 1 || $passwords[0]['uuid'] !== RONDO_SYNC_APP_UUID ) {
	WP_CLI::error( 'Check Sync application password binding.' );
}
if ( current_user_can( 'manage_options' ) || ! is_wp_error( apply_filters( 'authenticate', $user, '', '' ) ) ) {
	WP_CLI::error( 'Unexpected standing permissions or interactive authentication.' );
}
foreach ( [ '192.0.2.1', RONDO_SYNC_SOURCE_IP ] as $source ) {
	$_SERVER['REMOTE_ADDR'] = $source;
	$error = new WP_Error();
	do_action( 'wp_authenticate_application_password_errors', $error, $user, $passwords[0], '' );
	if ( $error->has_errors() === ( $source === RONDO_SYNC_SOURCE_IP ) ) {
		WP_CLI::error( 'Source restriction mismatch.' );
	}
}

$server = rest_get_server();
$denied = new WP_REST_Request( 'GET', '/wp/v2/people' );
if ( ! is_wp_error( apply_filters( 'rest_pre_dispatch', null, $server, $denied ) ) ) {
	WP_CLI::error( 'Missing credential was accepted.' );
}
Rondo_Sync_Service::authenticated( $user, $passwords[0] );
foreach ( [
	'GET /wp/v2/settings',
	'GET /wp/v2/plugins',
	'POST /wp/v2/users',
	'POST /rondo/v1/capability-sync/all',
	'POST /wp/v2/users/me/application-passwords',
	'POST /rondo/v1/twelve/schedule',
	'GET /rondo/v1/finance',
] as $pair ) {
	list( $method, $path ) = explode( ' ', $pair );
	$r = new WP_REST_Request( $method, $path );
	if ( ! is_wp_error( apply_filters( 'rest_pre_dispatch', null, $server, $r ) ) ) {
		WP_CLI::error( 'Unexpected route access ' . $pair );
	}
}

$ids = [];
foreach ( [
	'person'          => 'people',
	'team'            => 'teams',
	'commissie'       => 'commissies',
	'discipline_case' => 'discipline-cases',
	'rondo_todo'      => 'todos',
	'rondo_sponsor'   => 'sponsors',
] as $type => $base ) {
	$posts = get_posts( [
		'post_type'   => $type,
		'post_status' => $type === 'rondo_todo' ? 'rondo_open' : 'publish',
		'numberposts' => 1,
		'fields'      => 'ids',
	] );
	if ( ! $posts ) {
		WP_CLI::error( 'No sample available for ' . $type );
	}
	$ids[ $base ] = (int) $posts[0];
}

$count = 0;
foreach ( $server->get_routes() as $regex => $handlers ) {
	if ( ! preg_match( '~^/(wp/v2/|rondo/v1/)~', $regex ) ) {
		continue;
	}
	$path = preg_replace( '~\(\?P<[^>]+>[^)]+\)~', '1', $regex );
	foreach ( $ids as $base => $id ) {
		$path = str_replace( "/$base/1", "/$base/$id", $path );
	}
	foreach ( $handlers as $handler ) {
		foreach ( array_keys( $handler['methods'] ) as $method ) {
			$r = new WP_REST_Request( $method, $path );
			if ( $method === 'GET' || ! Rondo_Sync_Service::allowed( $r ) || ! preg_match( '~^' . $regex . '$~i', $path, $matches ) ) {
				continue;
			}
			$r->set_url_params( array_filter( $matches, 'is_string', ARRAY_FILTER_USE_KEY ) );
			$r->set_attributes( $handler );
			$result = apply_filters( 'rest_pre_dispatch', null, $server, $r );
			if ( ! $result ) {
				$result = apply_filters( 'rest_request_before_callbacks', null, $handler, $r );
				if ( ! $result ) {
					$result = call_user_func( $handler['permission_callback'], $r );
				}
				apply_filters( 'rest_request_after_callbacks', null, $handler, $r );
			}
			if ( $result !== true || current_user_can( 'manage_options' ) ) {
				WP_CLI::error( 'Check permission scope for ' . $method . ' ' . $regex );
			}
			++$count;
		}
	}
}
if ( $count < 32 ) {
	WP_CLI::error( 'Unexpected drop in registered write operations.' );
}
WP_CLI::success( "Checked $count write permissions, denied routes, login and source restrictions." );
