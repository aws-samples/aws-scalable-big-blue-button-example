import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { QUIET_API_LOG, QUIET_API_LOG_RUBY, SETUP_COMMAND, SETUP_ENV, SETUP_LOG, SETUP_RUBY } from '../src/greenlight-command.ts';

/**
 * The setup Ruby runs here under the system Ruby against stand-ins for the Greenlight parts it calls (Rails, Rake
 * tasks, SiteSetting, User). The stand-in of admin:create behaves like Greenlight 3.9.1's user:create: it prints the
 * password on standard output and ends the process. Needs ruby on PATH (the CI job installs it).
 */

const STUBS = `
require 'json'
$calls = []
at_exit { File.write(ENV.fetch('STUB_LOG'), JSON.generate($calls)) }
module Rails
  def self.application = self
  def self.load_tasks = $calls << ['load_tasks']
end
module Rake
  class Task
    def self.[](name) = new(name)
    def initialize(name) = @name = name
    def invoke(*args)
      $calls << ['rake', @name, *args]
      return unless @name == 'admin:create'
      puts "Password: #{args[2]}"
      exit(ENV['STUB_CREATE_FAILS'] ? 1 : 0)
    end
  end
end
class SiteSetting
  def self.joins(_) = self
  def self.find_by!(provider:, settings:)
    raise "Couldn't find SiteSetting #{settings[:name]}" if ENV['STUB_MISSING_SETTING'] == settings[:name]
    new(provider, settings[:name])
  end
  def initialize(provider, name) = (@provider, @name = provider, name)
  def update!(value:) = $calls << ['setting', @provider, @name, value]
end
class User
  def self.where(*args) = (($where ||= []) << args; self)
  def self.exists?
    $calls << ['exists?', *$where]
    ENV['STUB_EXISTING'].to_s.split(',').include?($where.last[1])
  end
end
`;

const PASSWORD = 'Sup3r-secret!pass';
const SETTINGS = { RegistrationMethod: 'invite', DefaultRecordingVisibility: 'Unpublished' };

function runSetup(env: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'greenlight-setup-'));
  try {
    fs.writeFileSync(path.join(dir, 'stubs.rb'), STUBS);
    const log = path.join(dir, 'calls.json');
    const run = spawnSync('ruby', ['-r', path.join(dir, 'stubs.rb'), '-e', SETUP_RUBY], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, STUB_LOG: log, [SETUP_ENV.siteSettings]: JSON.stringify(SETTINGS), [SETUP_ENV.adminEmail]: 'Admin@Example.com', [SETUP_ENV.adminPassword]: PASSWORD, ...env },
    });
    if (run.error) throw run.error;
    return { status: run.status, stdout: run.stdout, stderr: run.stderr, calls: JSON.parse(fs.readFileSync(log, 'utf8')) as unknown[][] };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// No db:create: the db-users helper creates the database, and Greenlight's role may not.
const SETUP_STEPS = [
  ['load_tasks'],
  ['rake', 'assets:precompile'], ['rake', 'db:migrate'], ['rake', 'db:migrate:with_data'],
  ['setting', 'greenlight', 'RegistrationMethod', 'invite'], ['setting', 'greenlight', 'DefaultRecordingVisibility', 'Unpublished'],
];

test('no administrator yet: bin/start steps, then the settings, then admin:create with the address and the password', () => {
  const run = runSetup();
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls, [
    ...SETUP_STEPS,
    ['exists?', [{ provider: 'greenlight' }], ['LOWER(email) = ?', 'admin@example.com']],
    ['rake', 'admin:create', 'Administrator', 'Admin@Example.com', PASSWORD],
  ]);
  assert.match(run.stderr, new RegExp(`${SETUP_LOG} site setting RegistrationMethod is invite`));
  assert.match(run.stderr, new RegExp(`${SETUP_LOG} creating the administrator`));
});

test('the password printed by admin:create reaches neither standard output nor standard error', () => {
  const run = runSetup();
  assert.equal(run.status, 0);
  assert.ok(!run.stdout.includes(PASSWORD), `stdout: ${run.stdout}`);
  assert.ok(!run.stderr.includes(PASSWORD), `stderr: ${run.stderr}`);
});

test('idempotent: an existing address (any case) means no admin:create, while the settings are applied again', () => {
  const run = runSetup({ STUB_EXISTING: 'admin@example.com' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls.slice(0, SETUP_STEPS.length), SETUP_STEPS);
  assert.ok(!run.calls.some((c) => c[1] === 'admin:create'));
  assert.match(run.stderr, /the administrator exists, unchanged/);
});

test('failures end with a non-zero exit: a missing site setting stops before the administrator; a failing admin:create', () => {
  const missing = runSetup({ STUB_MISSING_SETTING: 'DefaultRecordingVisibility' });
  assert.notEqual(missing.status, 0);
  assert.ok(!missing.calls.some((c) => c[1] === 'admin:create'));
  const failing = runSetup({ STUB_CREATE_FAILS: '1' });
  assert.equal(failing.status, 1);
  const noSettings = runSetup({ [SETUP_ENV.siteSettings]: '' });
  assert.notEqual(noSettings.status, 0);
});

test('the command: the app\'s own bin/rails runner, no shell, no secret value and only the two secret names', () => {
  assert.deepEqual(SETUP_COMMAND.entryPoint, ['bin/rails', 'runner']);
  assert.equal(SETUP_COMMAND.command.length, 1);
  const all = [...SETUP_COMMAND.entryPoint, ...SETUP_COMMAND.command].join('\n');
  assert.doesNotMatch(all, /\b(ba)?sh\b|-c\b|system\(|`|%x/);
  // The upstream defaults of admin:create (admin@example.com / Administrator1!) never run: both values are passed.
  assert.match(SETUP_RUBY, /invoke\('Administrator', email, ENV\.fetch\('ADMIN_PASSWORD'\)\)/);
  assert.doesNotMatch(SETUP_RUBY, /Administrator1!|db:seed/);
});

/**
 * QUIET_API_LOG (landing RC3, finding D11): the preload under the system Ruby against a stand-in of the gem's class as
 * bigbluebutton-api-ruby 2.0.0 builds it (a Logger of its own on standard output at INFO when no logger is passed).
 */
const API_STAND_IN = `
require 'logger'
module BigBlueButton
  class BigBlueButtonApi
    def initialize(url, secret, version = nil, logger = nil, sha256 = false)
      @logger = logger
      if logger.nil?
        @logger = Logger.new(STDOUT)
        @logger.level = Logger::INFO
      end
    end
    def call
      @logger.info('BigBlueButtonAPI: request=https://x/api/create?meta_endCallbackUrl=y%3Ftoken%3Dz&checksum=c')
      @logger.warn('BigBlueButtonAPI: detected unsupported version')
    end
  end
end
mine = Logger.new(STDOUT)
mine.level = Logger::DEBUG
BigBlueButton::BigBlueButtonApi.new('u', 's', '1.8').call
BigBlueButton::BigBlueButtonApi.new('u', 's', '1.8', mine).call
`;

test('QUIET_API_LOG: the writer stores the preload, which mutes the API client\'s INFO lines and leaves WARN and a passed logger alone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiet-api-log-'));
  try {
    const [ruby, e, writer, file, content] = QUIET_API_LOG.entryPoint;
    assert.deepEqual([ruby, e, file, content], ['ruby', '-e', '/preload/quiet_bigbluebutton_api_log.rb', QUIET_API_LOG_RUBY]);
    assert.equal(QUIET_API_LOG.rubyopt, `-r${file}`);
    assert.ok(file.startsWith(`${QUIET_API_LOG.dir}/`));
    const preload = path.join(dir, 'preload.rb');
    const written = spawnSync('ruby', ['-e', writer, preload, content], { encoding: 'utf8' });
    assert.equal(written.status, 0, written.stderr);
    assert.equal(fs.readFileSync(preload, 'utf8'), QUIET_API_LOG_RUBY);
    const run = (opts: string[]) => spawnSync('ruby', [...opts, '-e', API_STAND_IN], { encoding: 'utf8' });
    const lines = (out: string) => out.split('\n').filter(Boolean).map((l) => l.replace(/^.*-- : /, ''));
    const quiet = run([`-r${preload}`]);
    assert.equal(quiet.status, 0, quiet.stderr);
    assert.deepEqual(lines(quiet.stdout), [
      'BigBlueButtonAPI: detected unsupported version',
      'BigBlueButtonAPI: request=https://x/api/create?meta_endCallbackUrl=y%3Ftoken%3Dz&checksum=c',
      'BigBlueButtonAPI: detected unsupported version',
    ]);
    // Without the preload, the request line with checksum and token is written (the finding).
    assert.match(run([]).stdout.split('\n')[0], /request=.*checksum=c/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
