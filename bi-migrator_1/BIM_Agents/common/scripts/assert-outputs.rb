#!/usr/bin/env ruby
# frozen_string_literal: true
# GATE (after migrate.mjs) — the conversion output is complete and readable.
# Python twin: assert-outputs.py.
#
#   ruby scripts/assert-outputs.rb --work WORK [--max-gaps N] [--skill NAME]
#
# Checks migration-report.md / gaps.json / parity-plan.json / summary.json exist
# and parse, the converter's artifact exists and is readable (PBIP opens as JSON
# with its .SemanticModel/.Report, .twb is well-formed XML, Omni views are
# non-empty), and the parity plan has something to verify.
# Canonical copy: shared/scripts/node-gates/. Exit 0 pass, 1 fail, 2 usage.
require 'optparse'
require_relative 'lib/node_gates'

opts = {}
begin
  OptionParser.new do |p|
    p.on('--work DIR') { |v| opts[:work] = v }
    p.on('--max-gaps N', Integer, 'fail when there are more gaps than N') { |v| opts[:max] = v }
    p.on('--skill NAME') { |v| opts[:skill] = v }
  end.parse!
  raise OptionParser::MissingArgument, '--work' unless opts[:work]
rescue OptionParser::ParseError => e
  warn "usage error: #{e.message}"
  exit 2
end
skill = opts[:skill] || NodeGates.skill_name(__dir__)
begin
  ok, lines = NodeGates.assert_outputs(skill, File.expand_path(opts[:work]), opts[:max])
rescue ArgumentError => e
  warn e.message
  exit 2
end
lines.each { |l| ok ? puts(l) : warn(l) }
exit ok ? 0 : 1
