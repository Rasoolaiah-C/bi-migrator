#!/usr/bin/env ruby
# frozen_string_literal: true
# GATE (before migrate.mjs) — refuse to run on an unchecked / broken environment.
# Python twin: assert-doctor-ran.py.
#
#   ruby scripts/assert-doctor-ran.rb [--workdir DIR] [--need fabric,...] [--skill NAME]
#     [--skip-doctor-gate REASON]   # waive — REQUIRED reason; name it in your report
#
# Passes when the latest doctor report (<workdir>/doctor.json, else
# ~/.any-to-any-migration/doctor-<skill>.json) is for this skill, passed, and covered
# every --need this run requires. Canonical copy: shared/scripts/node-gates/.
# Exit 0 pass (or waived), 1 fail, 2 usage.
require 'json'
require 'optparse'
require 'time'
require_relative 'lib/node_gates'

opts = { needs: [] }
begin
  OptionParser.new do |p|
    p.on('--workdir DIR') { |v| opts[:dir] = v }
    p.on('--need LIST') { |v| opts[:needs] = v.split(',').map(&:strip).reject(&:empty?) }
    p.on('--skill NAME') { |v| opts[:skill] = v }
    p.on('--skip-doctor-gate REASON', 'waive the gate — REQUIRED reason') { |v| opts[:skip] = v }
  end.parse!
rescue OptionParser::ParseError => e
  warn "usage error: #{e.message}"
  exit 2
end
skill = opts[:skill] || NodeGates.skill_name(__dir__)

if opts[:skip]
  if opts[:skip].strip.empty?
    warn 'usage error: --skip-doctor-gate needs a reason'
    exit 2
  end
  puts "[SKIP] environment gate WAIVED (#{opts[:skip]}) — name this in your report."
  if opts[:dir]
    FileUtils.mkdir_p(opts[:dir])
    File.open(File.join(opts[:dir], 'waivers.jsonl'), 'a', encoding: 'utf-8') do |f|
      f.puts(JSON.generate({ 'gate' => 'doctor', 'reason' => opts[:skip], 'at' => Time.now.utc.iso8601 }))
    end
  end
  exit 0
end

ok, lines = NodeGates.assert_doctor(skill, opts[:dir], opts[:needs])
lines.each { |l| ok ? puts(l) : warn(l) }
exit ok ? 0 : 1
