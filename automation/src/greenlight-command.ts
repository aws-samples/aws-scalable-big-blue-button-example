/**
 * The container command of the one-off Greenlight setup task (Greenlight 3.9.1). The CDK app and the Terraform version
 * take it from the build output dist/greenlight-setup.json, so both run exactly this.
 *
 * One task run does three things in order, each safe to repeat:
 * 1. What Greenlight's own bin/start does before it serves, without db:create: assets:precompile, db:migrate,
 *    db:migrate:with_data. The setup runs before the Greenlight service ever starts, so the tables and the default site
 *    settings must exist first. The assets come first because a data migration stores the logo's asset path; without
 *    them it would store a link to github.com instead. The database exists already: the db-users helper creates it,
 *    owned by Greenlight's own role, which has no CREATEDB, so db:create would fail here. bin/start
 *    runs it too and goes on when it fails (no set -e in bin/start of release-3.9.1).
 * 2. The site settings (SITE_SETTINGS, a JSON object of setting name to value) through Greenlight's own models. The
 *    data migration creates RegistrationMethod as "open"; this sets it before any user is served.
 * 3. The administrator, only when no Greenlight account has that address yet, through Greenlight's own rake task
 *    admin:create. That task prints the password on standard output, so standard output goes to /dev/null for it.
 *    The task ends the process itself (exit 0, or exit 1 when the account is invalid), so it comes last.
 *
 * No shell: the entry point is the app's own bin/rails; the Ruby is one argument. The password reaches the container
 * only as the ECS secret ADMIN_PASSWORD and is never part of the command.
 */

export const SETUP_ENV = {
  siteSettings: 'SITE_SETTINGS',
  adminEmail: 'ADMIN_EMAIL',
  adminPassword: 'ADMIN_PASSWORD',
} as const;

/** Prefix of every line the setup writes itself (to standard error, which the task's log keeps). */
export const SETUP_LOG = 'greenlight-setup:';

export const SETUP_RUBY = [
  'Rails.application.load_tasks',
  '%w[assets:precompile db:migrate db:migrate:with_data].each { |task| Rake::Task[task].invoke }',
  `JSON.parse(ENV.fetch('${SETUP_ENV.siteSettings}')).each do |name, value|`,
  "  SiteSetting.joins(:setting).find_by!(provider: 'greenlight', settings: { name: name }).update!(value: value)",
  `  warn "${SETUP_LOG} site setting #{name} is #{value}"`,
  'end',
  `email = ENV.fetch('${SETUP_ENV.adminEmail}')`,
  "if User.where(provider: 'greenlight').where('LOWER(email) = ?', email.downcase).exists?",
  `  warn '${SETUP_LOG} the administrator exists, unchanged'`,
  'else',
  `  warn '${SETUP_LOG} creating the administrator'`,
  "  $stdout = File.open(File::NULL, 'w')",
  `  Rake::Task['admin:create'].invoke('Administrator', email, ENV.fetch('${SETUP_ENV.adminPassword}'))`,
  'end',
].join('\n');

export const SETUP_COMMAND = {
  entryPoint: ['bin/rails', 'runner'],
  command: [SETUP_RUBY],
} as const;

/**
 * Greenlight's BigBlueButton API client (gem bigbluebutton-api-ruby 2.0.0, which Greenlight 3.9.1 creates without a
 * logger) logs every call at INFO on a Logger of its own on standard output: "BigBlueButtonAPI: request=<URL>" with the
 * checksum and, for create, the meeting-end callback with its token (landing RC3, finding D11). LOG_LEVEL and Rails'
 * parameter filter do not reach that logger, and no setting does. This file, required through RUBYOPT before
 * anything else, sets that logger to WARN as soon as the gem's class is defined; WARN and ERROR lines stay, and a logger
 * Greenlight would pass itself is left alone. It requires nothing, so no gem is activated before Bundler.
 */
export const QUIET_API_LOG_RUBY = [
  '# Written by scalable-bigbluebutton (automation/src/greenlight-command.ts, QUIET_API_LOG): the BigBlueButton API client logs at WARN.',
  'module QuietBigBlueButtonApiLog',
  '  def initialize(*args)',
  '    super',
  '    @logger.level = ::Logger::WARN if args[3].nil? && @logger.respond_to?(:level=)',
  '  end',
  'end',
  'TracePoint.new(:end) do |tp|',
  "  next unless Module.instance_method(:name).bind_call(tp.self) == 'BigBlueButton::BigBlueButtonApi'",
  '  tp.self.prepend(QuietBigBlueButtonApiLog)',
  '  tp.disable',
  'end.enable',
].join('\n');

/**
 * How the Greenlight service gets QUIET_API_LOG_RUBY: a one-off container of the Greenlight image writes it into a
 * task-local volume (no shell: ruby writes its two arguments), Greenlight mounts the volume read-only and starts after
 * it succeeded, with RUBYOPT naming the file. The CDK app and the Terraform version read this from dist/greenlight-setup.json.
 */
const QUIET_API_LOG_FILE = '/preload/quiet_bigbluebutton_api_log.rb';
export const QUIET_API_LOG = {
  container: 'greenlight-quiet-api-log',
  volume: 'greenlight-preload',
  dir: '/preload',
  entryPoint: ['ruby', '-e', 'File.write(ARGV[0], ARGV[1])', QUIET_API_LOG_FILE, QUIET_API_LOG_RUBY],
  rubyopt: `-r${QUIET_API_LOG_FILE}`,
} as const;
