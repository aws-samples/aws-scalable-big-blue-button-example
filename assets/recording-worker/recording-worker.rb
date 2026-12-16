# The recording worker (landing S1-06c): one Fargate task per recording, from the same bbb-recordings image as the
# slot hosts, started by the recording-handoff function with RECORDING_ID. The CDK app and Terraform put this file
# into the container's entry point (ruby -e); it is this project's own code (MIT-0) and runs only the image's own
# recording chain:
#
#   1. done/<id> on the hand-off access point: the recording is published already, exit 0.
#   2. Copy queued/<id> (never a symlink) to the task's ephemeral storage as raw/<id>, so that two tasks never work in
#      one EFS directory.
#   3. Write recording.yml (the task's own Redis, the default steps from captions on, playback_host Scalelite's name),
#      scalelite.yml (spool /mnt/spool) and Scalelite's post-publish hook, checked against its SHA-256.
#   4. As the image's user 998: rap-enqueue.rb captions <id>, then one Resque worker with INTERVAL=0 for captions,
#      process and publish, which ends when no job is left.
#   5. Published and handed to Scalelite (both status files): write done/<id>, remove queued/<id>, exit 0.
#      Anything else: exit 1, queued/<id> stays for the next attempt (the function starts at most 3); the hand-off files
#      function removes it 14 days after the last attempt (landing S1-06f).
#
# No secret: Scalelite removes the recording-ready URL from the meeting (it calls Greenlight itself after its import),
# so post_publish_recording_ready_callback.rb finds none and never reads bbb-web.properties.
# The log carries the recording id, step names, paths and the chain's own log lines; no file content.
# RECORDING_WORKER_ROOT (tests only) puts every path below another directory.
require 'digest'
require 'fileutils'

module RecordingWorker
  ID = /\A[0-9a-f]{40}-[0-9]{13}\z/
  # The image's user that owns /usr/local/bigbluebutton (bigbluebutton/docker mod/recordings, supervisord.conf).
  CHAIN_UID = 998
  # shortcut: a fixed bound for one recording's processing; measure long meetings in REC-1 before raising it.
  TIMEOUT_SECONDS = 6 * 3600
  QUEUES = 'rap:captions,rap:process,rap:publish'

  module_function

  def log(line)
    $stdout.puts("recording-worker: #{line}")
    $stdout.flush
  end

  def paths(root)
    {
      handoff: "#{root}/mnt/handoff",
      recording: "#{root}/var/bigbluebutton/recording",
      published: "#{root}/var/bigbluebutton/published",
      captions: "#{root}/var/bigbluebutton/captions",
      logs: "#{root}/var/log/bigbluebutton",
      scripts: "#{root}/usr/local/bigbluebutton/core/scripts",
      config: "#{root}/etc/bigbluebutton/recording/recording.yml",
    }
  end

  def recording_yml(playback_host)
    [
      '# Written by the recording worker (landing S1-06c): its own Redis in the task, the default steps.',
      'redis_host: 127.0.0.1',
      'redis_port: 6379',
      "playback_host: #{playback_host}",
      'playback_protocol: https',
      '',
    ].join("\n")
  end

  def scalelite_yml
    [
      '# Written by the recording worker (landing S1-06c): the spool access point Scalelite\'s importer reads.',
      'work_dir: /var/bigbluebutton/recording/scalelite',
      'spool_dir: /mnt/spool',
      'extra_rsync_opts: []',
      '',
    ].join("\n")
  end

  # A real directory, not a symlink and not a file.
  def directory?(path)
    File.lstat(path).directory?
  rescue SystemCallError
    false
  end

  # Runs argv as the chain's user (when we are root), with a deadline; true when it ended with 0.
  def chain(argv, env, dir, deadline)
    pid = fork do
      if Process.uid.zero?
        # Only the chain user's own group: root's supplementary groups (0) go before the gid and uid change (landing S1-06f).
        Process.groups = [CHAIN_UID]
        Process::GID.change_privilege(CHAIN_UID)
        Process::UID.change_privilege(CHAIN_UID)
      end
      Dir.chdir(dir)
      exec(env, *argv)
    end
    loop do
      done, status = Process.wait2(pid, Process::WNOHANG)
      return status.success? if done
      if Time.now > deadline
        Process.kill('KILL', pid)
        Process.wait(pid)
        log("#{argv.first(3).join(' ')} still running after #{TIMEOUT_SECONDS} s, stopped")
        return false
      end
      sleep(1)
    end
  end

  # Copies the chain's log files to stdout as they grow, so that they reach the task's log group.
  def tail(files)
    offsets = Hash.new(0)
    Thread.new do
      loop do
        files.each do |f|
          next unless File.file?(f)
          File.open(f) do |io|
            io.seek(offsets[f])
            chunk = io.read
            offsets[f] += chunk.bytesize
            $stdout.write(chunk) unless chunk.empty?
          end
        end
        $stdout.flush
        sleep(2)
      end
    end
  end

  def run(env)
    id = env['RECORDING_ID'].to_s
    unless ID.match?(id)
      log('RECORDING_ID is not a recording id, nothing done')
      return 2
    end
    p = paths(env['RECORDING_WORKER_ROOT'].to_s)
    done = "#{p[:handoff]}/done/#{id}"
    queued = "#{p[:handoff]}/queued/#{id}"
    if File.exist?(done)
      log("#{id}: published already (done/), nothing to do")
      return 0
    end
    unless directory?(queued)
      log("#{id}: queued/#{id} is missing or no directory")
      return 1
    end
    script = env['SCALELITE_POST_PUBLISH'].to_s
    if Digest::SHA256.hexdigest(script) != env['SCALELITE_POST_PUBLISH_SHA256']
      log("#{id}: Scalelite's post-publish hook does not have its pinned SHA-256, nothing done")
      return 1
    end
    log("#{id}: attempt #{env['ATTEMPT'] || '?'}, copying queued/#{id} to the task's storage")
    # Each attempt renews the age the hand-off files function removes queued/<id> by (QUEUED_MAX_AGE_MS, landing
    # S1-06f), so that a recording sent back from the dead-letter queue keeps its raw copy for the full time.
    now = Time.now
    File.lutime(now, now, queued)
    raw = "#{p[:recording]}/raw/#{id}"
    FileUtils.rm_rf(raw)
    FileUtils.mkdir_p("#{p[:recording]}/raw")
    # Links inside the recording are copied as links, never followed.
    FileUtils.cp_r(queued, raw, preserve: true)
    %w[recorded archived sanity processed published].each { |s| FileUtils.mkdir_p("#{p[:recording]}/status/#{s}") }
    [p[:published], p[:captions], p[:logs], "#{p[:logs]}/presentation", "#{p[:recording]}/scalelite"].each { |d| FileUtils.mkdir_p(d) }
    FileUtils.mkdir_p(File.dirname(p[:config]))
    File.write(p[:config], recording_yml(env['PLAYBACK_HOST']))
    File.write("#{p[:scripts]}/scalelite.yml", scalelite_yml)
    FileUtils.mkdir_p("#{p[:scripts]}/post_publish")
    File.write("#{p[:scripts]}/post_publish/scalelite_post_publish.rb", script)
    # The log files exist before they are given to the chain's user, as the image's entrypoint.sh does it.
    logs = %w[recording.log post_publish.log].map { |f| "#{p[:logs]}/#{f}" }
    logs.each { |f| FileUtils.touch(f) }
    if Process.uid.zero?
      FileUtils.chown_R(CHAIN_UID, CHAIN_UID, [p[:recording], p[:published], p[:captions], p[:logs]])
    end
    tail(logs)

    deadline = Time.now + TIMEOUT_SECONDS
    chain_env = { 'HOME' => '/tmp' }
    enqueued = chain(%w[bundle exec ruby rap-enqueue.rb captions] + [id], chain_env, p[:scripts], deadline)
    ran = enqueued && chain(%w[bundle exec rake -f Rakefile resque:work], chain_env.merge('QUEUE' => QUEUES, 'INTERVAL' => '0'), p[:scripts], deadline)
    sleep(3) # the tail's last round
    published = File.exist?("#{p[:recording]}/status/published/#{id}-presentation.done")
    sent = File.exist?("#{p[:recording]}/status/published/#{id}-sender.done")
    unless enqueued && ran && published && sent
      log("#{id}: not finished (enqueued #{enqueued}, chain #{ran}, published #{published}, handed to Scalelite #{sent}); queued/#{id} stays")
      return 1
    end
    FileUtils.mkdir_p(File.dirname(done))
    File.write(done, "#{Time.now.utc.strftime('%Y-%m-%dT%H:%M:%SZ')}\n")
    FileUtils.rm_rf(queued)
    log("#{id}: published and handed to Scalelite, done/#{id} written, queued/#{id} removed")
    0
  rescue StandardError => e
    log("#{id}: #{e.class}: #{e.message}")
    1
  end
end

exit(RecordingWorker.run(ENV)) if $PROGRAM_NAME == __FILE__ || $PROGRAM_NAME == '-e'
