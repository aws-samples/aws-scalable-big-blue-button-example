# frozen_string_literal: true

# recording.offHost: hand-off to EFS, our own code (cdk/README.md, Operations).

require 'fileutils'
require 'json'

RECORD_ID = /\A[0-9a-f]{40}-[0-9]{13}\z/
RAW_DIR = ENV.fetch('HANDOFF_RAW_DIR', '/var/bigbluebutton/recording/raw')
STATUS_DIR = ENV.fetch('HANDOFF_STATUS_DIR', '/var/bigbluebutton/recording/status/handoff')
ARCHIVED_DIR = ENV.fetch('HANDOFF_ARCHIVED_DIR', '/var/bigbluebutton/recording/status/archived')
TARGET = ENV.fetch('HANDOFF_DIR', '/mnt/handoff')
ATTEMPTS = [Integer(ENV.fetch('HANDOFF_ATTEMPTS', '3')), 1].max
WAIT_SECONDS = Float(ENV.fetch('HANDOFF_WAIT_SECONDS', '20'))
NORECORD_SECONDS = Float(ENV.fetch('HANDOFF_NORECORD_SECONDS', '15'))
NORECORD_ROUNDS = Integer(ENV.fetch('HANDOFF_NORECORD_ROUNDS', '0'))
HANDED_OFF = %w[ready queued done].freeze
# shortcut: one bound for all attempts; measure in REC-1.
TIMEOUT_SECONDS = Float(ENV.fetch('HANDOFF_TIMEOUT_SECONDS', '1800'))
STAGE = ENV.fetch('HANDOFF_STAGE', '')

$stdout.sync = true

def log(line)
  $stdout.puts("recording-handoff: #{line}")
end

def handed_off?(id)
  HANDED_OFF.any? { |stage| File.exist?(File.join(TARGET, stage, id)) }
end

def fail_file(id)
  File.join(STATUS_DIR, "#{id}.fail")
end

def write_fail(id, text)
  FileUtils.mkdir_p(STATUS_DIR)
  # No write through a link at tmp or the .fail.
  tmp = "#{fail_file(id)}.#{Process.pid}"
  FileUtils.rm_f(tmp)
  File.write(tmp, "#{Time.now.utc.strftime('%Y-%m-%dT%H:%M:%SZ')} #{text}\n", flags: File::NOFOLLOW | File::EXCL)
  File.rename(tmp, fail_file(id))
rescue StandardError => e
  log("#{id}: cannot write #{fail_file(id)}: #{e.class}: #{e.message}")
end

def fail_mtime(id)
  File.lstat(fail_file(id)).mtime
rescue SystemCallError
  nil
end

def real_directory?(path)
  File.lstat(path).directory?
rescue SystemCallError
  false
end

def hand_off(id, attempt)
  source = File.join(RAW_DIR, id)
  raise "#{source} is not a directory" unless File.directory?(source) && !File.symlink?(source)

  copy = File.join(TARGET, 'tmp', "#{id}.#{Process.pid}.#{attempt}")
  dirs = [File.join(TARGET, 'tmp'), File.join(TARGET, 'ready')]
  FileUtils.mkdir_p(dirs)
  dirs.each { |d| raise "#{d} is not a directory" unless real_directory?(d) }
  begin
    FileUtils.cp_r(source, copy)
    File.rename(copy, File.join(TARGET, 'ready', id))
  rescue StandardError
    FileUtils.rm_rf(copy)
    raise
  end
end

def record_id(argv)
  at = argv.index('-m')
  id = at && argv[at + 1]
  id.is_a?(String) && RECORD_ID.match?(id) ? id : nil
end

def run(id)
  if handed_off?(id)
    FileUtils.rm_f(fail_file(id))
    log("#{id} is handed off already")
    return 0
  end
  error = nil
  1.upto(ATTEMPTS) do |attempt|
    begin
      hand_off(id, attempt)
    rescue StandardError => e
      error = e
      break if handed_off?(id)

      log("#{id}: attempt #{attempt} of #{ATTEMPTS} failed: #{e.class}: #{e.message}")
      sleep(WAIT_SECONDS * (2**(attempt - 1))) if attempt < ATTEMPTS
      next
    end
    error = nil
    break
  end
  if error.nil? || handed_off?(id)
    FileUtils.rm_f(fail_file(id))
    log("#{id} handed off to #{File.join(TARGET, 'ready', id)}")
    return 0
  end
  write_fail(id, "#{ATTEMPTS} attempts, last: #{error.class}: #{error.message}")
  log("#{id}: not handed off after #{ATTEMPTS} attempts; run rap-enqueue.rb sanity #{id} to try again")
  1
end

# Only the child touches EFS; after the KILL the parent reads its status for 1 s.
def run_with_deadline(argv)
  id = record_id(argv)
  unless id
    log('refused: -m needs a record id of 40 hex digits, a hyphen and 13 digits')
    return 2
  end
  before = fail_mtime(id)
  pid = fork { exit!(run(id)) }
  deadline = Time.now + TIMEOUT_SECONDS
  loop do
    done, status = Process.wait2(pid, Process::WNOHANG)
    return 0 if done && status.success?
    if done
      why = "hand-off ended by #{status.signaled? ? "signal #{Signal.signame(status.termsig)}" : "exit #{status.exitstatus}"}"
      if fail_mtime(id) == before
        write_fail(id, why)
        log("#{id}: #{why}; run rap-enqueue.rb sanity #{id} to try again")
      end
      return 1
    end
    break if Time.now > deadline

    sleep(0.2)
  end
  begin
    Process.kill('KILL', pid)
  rescue Errno::ESRCH
    nil
  end
  status = nil
  5.times { (status = Process.wait2(pid, Process::WNOHANG)&.last) ? break : sleep(0.2) }
  return 0 if status&.success?
  return 1 if status && fail_mtime(id) != before

  Process.detach(pid) unless status
  write_fail(id, "no hand-off within #{TIMEOUT_SECONDS.round} s, stopped")
  log("#{id}: no hand-off within #{TIMEOUT_SECONDS.round} s, stopped; run rap-enqueue.rb sanity #{id} to try again")
  1
end

def mark_norecord(marked)
  names = begin
    Dir.children(ARCHIVED_DIR).sort
  rescue Errno::ENOENT
    []
  end
  names.each do |name|
    id = name.delete_suffix('.norecord')
    next if id == name || !RECORD_ID.match?(id) || marked[id]

    dir = File.join(TARGET, 'norecord')
    FileUtils.mkdir_p(dir)
    begin
      File.open(File.join(dir, id), File::WRONLY | File::CREAT | File::EXCL | File::NOFOLLOW, 0o644, &:close)
      log("#{id}: archived without recording marks, #{File.join(dir, id)} written")
    rescue Errno::EEXIST
      nil
    end
    marked[id] = true
  end
end

# One JSON line per new .fail; host disk only.
def report_failures(reported)
  names = begin
    Dir.children(STATUS_DIR).sort
  rescue Errno::ENOENT
    []
  end
  names.each do |name|
    id = name.delete_suffix('.fail')
    next if id == name || !RECORD_ID.match?(id)

    path = File.join(STATUS_DIR, name)
    stat = File.lstat(path)
    next if !stat.file? || reported[id] == stat.mtime

    reported[id] = stat.mtime
    # scrub: byte 512 may cut a character.
    $stdout.puts(JSON.generate({ recordingHandoff: 'failed', stage: STAGE, id: id, reason: File.read(path, 512).force_encoding('UTF-8').scrub.strip }))
  end
end

def watch_norecord
  marked = {}
  round = 0
  # Own thread: a hanging marker write does not hold back a failure line.
  reported = {}
  lock = Mutex.new
  report = lambda do
    lock.synchronize { report_failures(reported) }
  rescue StandardError => e
    log("failures: #{e.class}: #{e.message}")
  end
  Thread.new do
    loop do
      report.call
      sleep(NORECORD_SECONDS)
    end
  end
  loop do
    begin
      mark_norecord(marked)
    rescue StandardError => e
      log("norecord: #{e.class}: #{e.message}")
    end
    round += 1
    if NORECORD_ROUNDS.positive? && round >= NORECORD_ROUNDS
      report.call
      break
    end

    sleep(NORECORD_SECONDS)
  end
  0
end

exit(ARGV == ['--norecord'] ? watch_norecord : run_with_deadline(ARGV))
