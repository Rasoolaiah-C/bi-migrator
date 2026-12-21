# frozen_string_literal: true
#
# node_gates.rb — environment check + phase gates for the Node.js converters
# (tableau-to-powerbi, qlik-to-powerbi, powerbi-to-omni, powerbi-to-tableau,
# tableau-to-streamlit, powerbi-to-streamlit, powerbi-to-quicksight, tableau-to-quicksight,
# microstrategy-to-tableau).
#
# Canonical copy: shared/lib/ (vendored into each of those plugins' scripts/lib/).
# Python twin: shared/lib/node_gates.py — same public API, same doctor.json /
# signoff.json formats, same verdicts. tools/lint-twin-parity.rb keeps them aligned.
#
# The converters themselves need only Node 18+. These gates turn the SKILL.md
# prose ("run the doctor first", "review every gap with the user", "parity is a
# hard gate") into checks that stop the run with the exact remediation.
#
# Files:
#   <WORK>/doctor.json, ~/.any-to-any-migration/doctor-<skill>.json   written by doctor
#   <WORK>/signoff.json   the user's decisions: one entry per gap / non-PASS parity check
#
# Stdlib only; Ruby 2.6 floor (no filter_map / tally).

require 'json'
require 'digest'
require 'fileutils'
require 'net/http'
require 'open3'
require 'time'
require 'uri'

module NodeGates
  VERSION = 1
  MIN_NODE = 18
  DECISIONS = %w[accepted fixed-by-hand deferred recreated].freeze

  COMMON_OUTPUTS = %w[migration-report.md gaps.json parity-plan.json summary.json].freeze
  CREDENTIALS = {
    'tableau' => { 'required' => %w[TABLEAU_SERVER_URL TABLEAU_PAT_NAME TABLEAU_PAT_SECRET], 'optional' => %w[TABLEAU_SITE_CONTENT_URL TABLEAU_API_VERSION],
                   'hosts' => ['$TABLEAU_SERVER_URL'] },
    'tableau-db' => { 'required' => %w[TABLEAU_DB_USERNAME TABLEAU_DB_PASSWORD], 'optional' => [], 'hosts' => [] },
    'fabric' => { 'required' => [], 'optional' => %w[PBI_TENANT PBI_CLIENT_ID PBI_TOKEN_CACHE FABRIC_ACCESS_TOKEN POWERBI_ACCESS_TOKEN],
                  'hosts' => %w[https://login.microsoftonline.com https://api.fabric.microsoft.com https://api.powerbi.com] },
    'omni' => { 'required' => %w[OMNI_BASE_URL OMNI_API_TOKEN], 'optional' => [], 'hosts' => ['$OMNI_BASE_URL'] },
    'microstrategy' => { 'required' => %w[MSTR_BASE_URL MSTR_USERNAME MSTR_PASSWORD MSTR_PROJECT_ID], 'optional' => %w[MSTR_LOGIN_MODE],
                         'hosts' => ['$MSTR_BASE_URL'] },
    'aws' => { 'required' => [], 'optional' => %w[AWS_PROFILE AWS_REGION AWS_DEFAULT_REGION AWS_ACCOUNT_ID AWS_ACCESS_KEY_ID], 'hosts' => [],
               'note' => 'the AWS CLI sign-in (profile, SSO or environment keys)', 'cli' => %w[aws --version] },
  }.freeze

  # needs: what each optional mode of the converter needs (doctor --need a,b)
  PROFILES = {
    'tableau-to-powerbi' => { 'artifact' => 'pbip/*.pbip', 'kind' => 'pbip', 'plan_key' => 'visuals',
                              'needs' => { 'tableau' => 'download the workbook / Tableau-side parity', 'fabric' => 'publish + Power BI-side parity' } },
    'qlik-to-powerbi' => { 'artifact' => 'pbip/*.pbip', 'kind' => 'pbip', 'plan_key' => 'visuals',
                           'needs' => { 'fabric' => 'publish + Power BI-side parity' } },
    'powerbi-to-omni' => { 'artifact' => 'omni/model/*.view', 'kind' => 'omni', 'plan_key' => 'checks',
                           'needs' => { 'fabric' => 'live report intake + Power BI-side parity', 'omni' => 'publish + Omni-side parity' } },
    'powerbi-to-tableau' => { 'artifact' => 'tableau/*.twb', 'kind' => 'twb', 'plan_key' => 'visuals',
                              'needs' => { 'fabric' => 'live report intake + Power BI-side parity', 'tableau' => 'publish + Tableau-side parity',
                                           'tableau-db' => 'publish --embed-credentials' } },
    'tableau-to-streamlit' => { 'artifact' => 'streamlit/streamlit_app.py', 'kind' => 'streamlit', 'plan_key' => 'visuals',
                                'needs' => { 'tableau' => 'download the workbook / Tableau-side parity' } },
    'powerbi-to-streamlit' => { 'artifact' => 'streamlit/streamlit_app.py', 'kind' => 'streamlit', 'plan_key' => 'visuals',
                                'needs' => { 'fabric' => 'live report intake + Power BI-side parity' } },
    'powerbi-to-quicksight' => { 'artifact' => 'quicksight/analysis.json', 'kind' => 'quicksight', 'plan_key' => 'visuals',
                                 'needs' => { 'fabric' => 'live report intake + Power BI-side parity', 'aws' => 'deploy to Amazon Quick Sight' } },
    'tableau-to-quicksight' => { 'artifact' => 'quicksight/analysis.json', 'kind' => 'quicksight', 'plan_key' => 'visuals',
                                 'needs' => { 'tableau' => 'download the workbook / Tableau-side parity', 'aws' => 'deploy to Amazon Quick Sight' } },
    'microstrategy-to-tableau' => { 'artifact' => 'tableau/*.twb', 'kind' => 'twb', 'plan_key' => 'visuals',
                                    'needs' => { 'microstrategy' => 'live intake + MicroStrategy-side parity', 'tableau' => 'publish + Tableau-side parity',
                                                 'tableau-db' => 'publish --embed-credentials' } },
  }.freeze

  # ------------------------------------------------------------------ helpers

  # skill dir = parent of the scripts/ dir the CLI lives in
  def self.skill_name(scripts_dir)
    File.basename(File.dirname(File.expand_path(scripts_dir)))
  end

  # any other <source>-to-powerbi converter: PBIP output, Fabric for publish + Power BI-side
  # parity, plus the source-access needs it declares in gate-profile.json next to this file:
  #   {"needs": {"looker": "live parity"}, "credentials": {"looker": {"required": [...], "optional": [...], "hosts": ["$URL_VAR"]}}}
  PBIP_DEFAULT = { 'artifact' => 'pbip/*.pbip', 'kind' => 'pbip', 'plan_key' => 'visuals',
                   'needs' => { 'fabric' => 'publish + Power BI-side parity' } }.freeze

  def self.local_profile
    d = load_json(File.join(__dir__, 'gate-profile.json'))
    d.is_a?(Hash) ? d : {}
  end

  def self.profile(skill)
    if !PROFILES.key?(skill) && skill.to_s.end_with?('-to-powerbi')
      loc = local_profile
      return PBIP_DEFAULT.merge('needs' => PBIP_DEFAULT['needs'].merge(loc['needs'] || {}), 'credentials' => loc['credentials'] || {})
    end

    PROFILES[skill] or raise ArgumentError, "unknown skill '#{skill}' (known: #{PROFILES.keys.join(', ')}); pass --skill"
  end

  def self.load_json(path)
    return nil unless File.file?(path)

    JSON.parse(File.read(path, encoding: 'bom|utf-8'))
  rescue JSON::ParserError
    :invalid
  end

  def self.write_json(path, obj)
    FileUtils.mkdir_p(File.dirname(path))
    File.write(path, JSON.pretty_generate(obj) + "\n", encoding: 'utf-8')
    path
  end

  # stable id for a gap / parity result: first 10 hex of sha1 over its identifying fields
  def self.item_id(item, fields)
    Digest::SHA1.hexdigest(fields.map { |f| item[f].to_s }.join("\u0001"))[0, 10]
  end

  def self.gap_id(gap)
    item_id(gap, %w[kind table page field detail])
  end

  def self.parity_id(result)
    item_id(result, %w[page worksheet visualId title n kind])
  end

  def self.home_dir
    File.join(Dir.home, '.any-to-any-migration')
  end

  # ------------------------------------------------------------------ doctor

  def self.node_version
    out, status = Open3.capture2e('node', '--version')
    return nil unless status.success?

    m = out.strip.match(/\Av?(\d+)\.(\d+)\.(\d+)/)
    m ? [m[1].to_i, m[2].to_i, m[3].to_i] : nil
  rescue SystemCallError
    nil
  end

  def self.reachable(url, timeout = 8)
    uri = URI(url)
    return [false, 'not an http(s) URL'] unless %w[http https].include?(uri.scheme)

    Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == 'https', open_timeout: timeout, read_timeout: timeout) do |http|
      res = http.request(Net::HTTP::Head.new(uri.path.empty? ? '/' : uri.path))
      [true, "HTTP #{res.code}"]
    end
  rescue StandardError => e
    [false, e.class.name.split('::').last]
  end

  def self.doctor(skill, skill_dir, workdir: nil, needs: [], online: false)
    prof = profile(skill)
    checks = []
    add = lambda { |id, level, ok, detail| checks << { 'id' => id, 'level' => level, 'ok' => ok, 'detail' => detail } }

    v = node_version
    if v.nil?
      add.call('node', 'fail', false, 'node not found on PATH — install Node.js 18+ (https://nodejs.org) and reopen the shell')
    else
      add.call('node', 'fail', v[0] >= MIN_NODE, "node #{v.join('.')}#{v[0] >= MIN_NODE ? '' : " — need #{MIN_NODE}+"}")
    end

    %w[scripts/migrate.mjs scripts/parity.mjs scripts/lib/powerbi/args.mjs].each do |rel|
      p = File.join(skill_dir, rel)
      unless File.file?(p)
        add.call("file:#{rel}", 'fail', false, "#{rel} missing — reinstall the plugin")
        next
      end
      next unless v && v[0] >= MIN_NODE && rel.start_with?('scripts/') && rel.count('/') == 1

      out, st = Open3.capture2e('node', '--check', p)
      add.call("syntax:#{rel}", 'fail', st.success?, st.success? ? "#{rel} parses" : "#{rel}: #{out.lines.first(3).join.strip}")
    end

    if workdir
      begin
        FileUtils.mkdir_p(workdir)
        probe = File.join(workdir, ".doctor-probe-#{Process.pid}")
        File.write(probe, 'ok')
        File.delete(probe)
        add.call('workdir', 'fail', true, "#{workdir} is writable")
      rescue SystemCallError => e
        add.call('workdir', 'fail', false, "#{workdir} is not writable (#{e.class.name.split('::').last})")
      end
    end

    unknown = needs - prof['needs'].keys
    add.call('need', 'fail', false, "unknown --need #{unknown.join(', ')} for #{skill} (choose from #{prof['needs'].keys.join(', ')})") unless unknown.empty?
    prof['needs'].each do |need, why|
      cred = (prof['credentials'] || {})[need] || CREDENTIALS[need]
      required = needs.include?(need)
      missing = cred['required'].reject { |k| ENV[k] && !ENV[k].empty? }
      level = required ? 'fail' : 'info'
      detail = if cred['required'].empty?
                 "#{need} (#{why}): #{cred['note'] || 'device-code sign-in'} at run time, no env needed"
               elsif missing.empty?
                 "#{need} (#{why}): #{cred['required'].join(', ')} set"
               else
                 "#{need} (#{why}): missing #{missing.join(', ')}#{required ? '' : ' — only needed for that mode'}"
               end
      add.call("credentials:#{need}", level, missing.empty?, detail)
      if cred['cli'] && required
        cli_ok = begin
          _out, cli_st = Open3.capture2e(*cred['cli'])
          cli_st.success?
        rescue SystemCallError
          false
        end
        add.call("cli:#{cred['cli'][0]}", 'fail', cli_ok, cli_ok ? "#{cred['cli'][0]} CLI found" : "#{cred['cli'][0]} CLI not found on PATH — install it and sign in (for AWS: https://aws.amazon.com/cli/, then aws configure or aws sso login)")
      end
      next unless online && required

      cred['hosts'].each do |h|
        url = h.start_with?('$') ? ENV[h[1..-1]].to_s : h
        next if url.empty?

        ok, how = reachable(url)
        add.call("reach:#{URI(url).host rescue url}", 'fail', ok, "#{URI(url).host rescue url}: #{ok ? "reachable (#{how})" : "unreachable (#{how}) — check proxy / VPN"}")
      end
    end

    pass = checks.none? { |c| c['level'] == 'fail' && !c['ok'] }
    { 'version' => VERSION, 'skill' => skill, 'pass' => pass, 'runtime' => "ruby #{RUBY_VERSION}",
      'node' => v ? v.join('.') : nil, 'needs' => needs, 'online' => online, 'ran_at' => Time.now.utc.iso8601, 'checks' => checks }
  end

  def self.write_doctor(report, workdir = nil)
    paths = [write_json(File.join(home_dir, "doctor-#{report['skill']}.json"), report)]
    paths << write_json(File.join(workdir, 'doctor.json'), report) if workdir
    paths
  end

  # ------------------------------------------------------------------ gates
  # Every gate returns [ok, lines]; the CLI prints the lines and exits 0 / 1.

  def self.assert_doctor(skill, workdir = nil, needs = [])
    candidates = []
    candidates << File.join(workdir, 'doctor.json') if workdir
    candidates << File.join(home_dir, "doctor-#{skill}.json")
    path = candidates.find { |p| File.file?(p) }
    fix = "run: ruby scripts/doctor.rb#{workdir ? " --workdir #{workdir}" : ''}#{needs.empty? ? '' : " --need #{needs.join(',')}"}   (or python scripts/doctor.py ...)"
    return [false, ['[FAIL] environment gate — no doctor report found (the environment check never ran).', "       #{fix}"]] unless path

    d = load_json(path)
    return [false, ["[FAIL] environment gate — #{path} is not valid JSON.", "       #{fix}"]] unless d.is_a?(Hash)
    return [false, ["[FAIL] environment gate — #{path} is for '#{d['skill']}', not '#{skill}'.", "       #{fix}"]] if d['skill'] != skill

    unless d['pass']
      bad = (d['checks'] || []).select { |c| c['level'] == 'fail' && !c['ok'] }.map { |c| "       - #{c['id']}: #{c['detail']}" }
      return [false, ["[FAIL] environment gate — the last doctor run FAILED (#{path}):", *bad, "       fix the items above, then #{fix}"]]
    end
    missing = needs - (d['needs'] || [])
    return [false, ["[FAIL] environment gate — the doctor did not check #{missing.join(', ')} (this run needs it).", "       #{fix}"]] unless missing.empty?

    age_h = ((Time.now.utc - Time.parse(d['ran_at'].to_s)) / 3600.0).round(1)
    lines = ["[PASS] environment gate — doctor passed #{age_h} h ago (#{path})"]
    lines << '       WARN: older than 7 days — re-run the doctor if anything changed.' if age_h > 168
    [true, lines]
  rescue ArgumentError
    [false, ["[FAIL] environment gate — #{path} has no valid ran_at.", "       #{fix}"]]
  end

  def self.artifact_check(kind, path)
    text = File.read(path, encoding: 'bom|utf-8')
    case kind
    when 'pbip'
      JSON.parse(text)
      base = path.sub(/\.pbip\z/i, '')
      return "#{File.basename(base)}.SemanticModel/ missing" unless File.directory?("#{base}.SemanticModel")
      return "#{File.basename(base)}.Report/ missing" unless File.directory?("#{base}.Report")
    when 'omni'
      return 'empty view file' if text.strip.empty?
    when 'quicksight'
      d = JSON.parse(text)['Definition']
      return 'no Definition.Sheets' unless d.is_a?(Hash) && d['Sheets'].is_a?(Array) && !d['Sheets'].empty?
      return 'no datasets/*.json next to it' if Dir.glob(File.join(File.dirname(path), 'datasets', '*.json')).empty?

      v = load_json(File.join(File.dirname(File.dirname(path)), 'validation.json'))
      return "validation.json lists #{v['errors'].size} error(s)" if v.is_a?(Hash) && v['errors'].is_a?(Array) && !v['errors'].empty?
    when 'twb'
      return 'no <workbook> root' unless text =~ /<workbook[\s>]/

      begin
        require 'rexml/document' # a bundled gem on Ruby 3+: may be absent
        REXML::Document.new(text)
      rescue LoadError
        return 'not well-formed (unclosed <workbook>)' unless text =~ %r{</workbook>\s*\z}
      end
      return 'no <datasource>' unless text.include?('<datasource ')
    when 'streamlit'
      return 'not a Streamlit entry script (no import streamlit)' unless text.include?('import streamlit')

      app = File.dirname(path)
      %w[queries.py common.py].each { |f| return "#{f} missing next to it" unless File.file?(File.join(app, f)) }
      return 'queries.py has no QUERIES table' unless File.read(File.join(app, 'queries.py'), encoding: 'bom|utf-8').include?('QUERIES = {')
    end
    nil
  rescue JSON::ParserError => e
    "invalid JSON (#{e.message[0, 80]})"
  rescue StandardError => e
    "unreadable (#{e.class.name.split('::').last}: #{e.message[0, 80]})"
  end

  def self.assert_outputs(skill, work, max_gaps = nil)
    prof = profile(skill)
    errs = []
    COMMON_OUTPUTS.each { |f| errs << "#{f} missing" unless File.file?(File.join(work, f)) }
    arts = Dir.glob(File.join(work, prof['artifact']))
    errs << "no #{prof['artifact']} — migrate.mjs did not finish" if arts.empty?
    arts.each do |a|
      e = artifact_check(prof['kind'], a)
      errs << "#{a.sub(work + '/', '')}: #{e}" if e
    end
    gaps = load_json(File.join(work, 'gaps.json'))
    summary = load_json(File.join(work, 'summary.json'))
    plan = load_json(File.join(work, 'parity-plan.json'))
    { 'gaps.json' => gaps, 'summary.json' => summary, 'parity-plan.json' => plan }.each do |f, j|
      errs << "#{f} is not valid JSON" if j == :invalid
    end
    gap_list = gaps.is_a?(Hash) ? (gaps['gaps'] || []) : []
    errs << 'gaps.json has no "gaps" array' if gaps.is_a?(Hash) && !gaps['gaps'].is_a?(Array)
    checks = plan.is_a?(Hash) ? (plan[prof['plan_key']] || []) : []
    errs << "parity-plan.json has no #{prof['plan_key']} — nothing can be verified, so the parity gate cannot pass" if plan.is_a?(Hash) && checks.empty?
    errs << "#{gap_list.size} gaps > --max-gaps #{max_gaps}" if max_gaps && gap_list.size > max_gaps
    return [false, ['[FAIL] output gate — the conversion output is incomplete:', *errs.map { |e| "       - #{e}" }, '       re-run migrate.mjs into the same --out, then this gate.']] unless errs.empty?

    by_kind = Hash.new(0)
    gap_list.each { |g| by_kind[g['kind'].to_s] += 1 }
    [true, ["[PASS] output gate — #{arts.size} artifact(s), #{checks.size} parity check(s), #{gap_list.size} gap(s)#{by_kind.empty? ? '' : " (#{by_kind.map { |k, n| "#{k} #{n}" }.join(', ')})"}"]]
  end

  def self.signoff_path(work)
    File.join(work, 'signoff.json')
  end

  def self.signed?(entry)
    entry.is_a?(Hash) && DECISIONS.include?(entry['decision'].to_s) && !entry['reason'].to_s.strip.empty? && !entry['by'].to_s.strip.empty?
  end

  # write/merge signoff.json with an empty entry for every unsigned gap / parity result
  def self.signoff_template(work)
    so = load_json(signoff_path(work))
    so = {} unless so.is_a?(Hash)
    so['_how'] = "One entry per item: decision = #{DECISIONS.join(' | ')}; reason and by (who agreed) are required."
    so['gaps'] ||= {}
    so['parity'] ||= {}
    gaps = load_json(File.join(work, 'gaps.json'))
    (gaps.is_a?(Hash) ? gaps['gaps'] || [] : []).each do |g|
      so['gaps'][gap_id(g)] ||= { 'what' => "#{g['kind']}: #{[g['table'], g['page'], g['field']].compact.join(' / ')} — #{g['detail'].to_s[0, 160]}", 'decision' => '', 'reason' => '', 'by' => '' }
    end
    par = load_json(File.join(work, 'parity.json'))
    (par.is_a?(Hash) ? par['results'] || [] : []).each do |r|
      next if r['verdict'] == 'PASS'

      so['parity'][parity_id(r)] ||= { 'what' => "#{r['verdict']}: #{[r['page'], r['worksheet'] || r['title']].compact.join(' / ')}", 'decision' => '', 'reason' => '', 'by' => '' }
    end
    write_json(signoff_path(work), so)
  end

  def self.assert_gaps_reviewed(work)
    gaps = load_json(File.join(work, 'gaps.json'))
    return [false, ['[FAIL] gap-review gate — gaps.json missing or invalid; run migrate.mjs first.']] unless gaps.is_a?(Hash)

    so = load_json(signoff_path(work))
    so = {} unless so.is_a?(Hash)
    signed = so['gaps'].is_a?(Hash) ? so['gaps'] : {}
    open_items = (gaps['gaps'] || []).reject { |g| signed?(signed[gap_id(g)]) }
    total = (gaps['gaps'] || []).size
    if open_items.empty?
      sec = (gaps['gaps'] || []).count { |g| g['kind'] == 'security' }
      return [true, ["[PASS] gap-review gate — all #{total} gap(s) signed off#{sec.positive? ? " (incl. #{sec} security/RLS)" : ''}."]]
    end

    lines = ["[FAIL] gap-review gate — #{open_items.size} of #{total} gap(s) have no sign-off in #{signoff_path(work)}:"]
    open_items.first(25).each { |g| lines << "       - [#{gap_id(g)}] #{g['kind']}#{g['kind'] == 'security' ? ' (RLS — never drop silently)' : ''}: #{g['detail'].to_s[0, 140]}" }
    lines << "       … and #{open_items.size - 25} more" if open_items.size > 25
    lines << '       Review each with the user, then fill decision / reason / by (template: --write-template).'
    [false, lines]
  end

  def self.assert_parity(work)
    par = load_json(File.join(work, 'parity.json'))
    return [false, ['[FAIL] parity gate — parity.json missing or invalid: run node scripts/parity.mjs --work <WORK> first.']] unless par.is_a?(Hash)

    summ = File.join(work, 'summary.json')
    if File.file?(summ) && File.mtime(File.join(work, 'parity.json')) < File.mtime(summ)
      return [false, ['[FAIL] parity gate — parity.json is older than the last migrate.mjs run (stale): re-run parity.mjs.']]
    end
    results = par['results'] || []
    return [false, ['[FAIL] parity gate — parity.json has no results.']] if results.empty?

    so = load_json(signoff_path(work))
    signed = so.is_a?(Hash) && so['parity'].is_a?(Hash) ? so['parity'] : {}
    passed = results.count { |r| r['verdict'] == 'PASS' }
    open_items = results.reject { |r| r['verdict'] == 'PASS' || signed?(signed[parity_id(r)]) }
    accepted = results.size - passed - open_items.size
    return [true, ["[PASS] parity gate — #{passed} PASS, #{accepted} non-PASS accepted by the user, of #{results.size}."]] if open_items.empty?

    lines = ["[FAIL] parity gate — #{open_items.size} check(s) neither PASS nor signed off:"]
    open_items.first(25).each { |r| lines << "       - [#{parity_id(r)}] #{r['verdict']} #{[r['page'], r['worksheet'] || r['title']].compact.join(' / ')}: #{(r['detail'] || '').to_s[0, 120]}" }
    lines << '       Fix the cause and re-run migrate + parity, or explain each to the user and record their decision in signoff.json (--write-template).'
    [false, lines]
  end
end
