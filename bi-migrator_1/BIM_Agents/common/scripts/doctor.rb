#!/usr/bin/env ruby
# frozen_string_literal: true
# Phase 0 — environment check for this Node.js converter. Python twin: doctor.py.
#
#   ruby scripts/doctor.rb [--workdir DIR] [--need fabric,tableau,omni,tableau-db] [--online] [--skill NAME] [--json]
#
# Checks Node 18+, that the converter's scripts are intact and parse, that the
# workdir is writable, and (for each --need) that the credentials that mode
# needs are set — presence only, values are never printed. --online also checks
# the needed hosts are reachable. Writes ~/.any-to-any-migration/doctor-<skill>.json
# (+ <workdir>/doctor.json) for scripts/assert-doctor-ran.rb.
# Canonical copy: shared/scripts/node-gates/. Exit 0 pass, 1 fail, 2 usage.
require 'json'
require 'optparse'
require_relative 'lib/node_gates'

opts = { needs: [] }
begin
  OptionParser.new do |p|
    p.on('--workdir DIR') { |v| opts[:dir] = v }
    p.on('--need LIST', 'comma list of modes to check credentials for') { |v| opts[:needs] = v.split(',').map(&:strip).reject(&:empty?) }
    p.on('--online', 'also check the needed hosts are reachable') { opts[:online] = true }
    p.on('--skill NAME', 'override the skill (default: this skill directory)') { |v| opts[:skill] = v }
    p.on('--json', 'print the report as JSON') { opts[:json] = true }
  end.parse!
rescue OptionParser::ParseError => e
  warn "usage error: #{e.message}"
  exit 2
end

skill = opts[:skill] || NodeGates.skill_name(__dir__)
begin
  rep = NodeGates.doctor(skill, File.dirname(__dir__), workdir: opts[:dir], needs: opts[:needs], online: opts[:online] ? true : false)
rescue ArgumentError => e
  warn e.message
  exit 2
end
paths = NodeGates.write_doctor(rep, opts[:dir])
if opts[:json]
  puts JSON.pretty_generate(rep)
else
  rep['checks'].each do |c|
    tag = if c['ok'] then '[ OK ]' elsif c['level'] == 'fail' then '[FAIL]' else '[info]' end
    puts "#{tag} #{c['detail']}"
  end
  puts "#{rep['pass'] ? 'PASS' : 'FAIL'}: #{skill} environment (#{rep['runtime']}) — wrote #{paths.join(', ')}"
end
exit rep['pass'] ? 0 : 1
