#!/usr/bin/env ruby
# frozen_string_literal: true
# HARD GATE (parity) — the migration is done only when every parity check is
# PASS or the user accepted it. Python twin: assert-parity.py.
#
#   ruby scripts/assert-parity.rb --work WORK [--write-template]
#
# Fails when parity.json is missing, older than the last migrate.mjs run, or has
# a non-PASS result with no "parity" entry in <WORK>/signoff.json (decision,
# reason, by). There is no skip flag: a non-PASS is fixed or explained to and
# accepted by the user. Canonical copy: shared/scripts/node-gates/.
# Exit 0 pass, 1 fail, 2 usage.
require 'optparse'
require_relative 'lib/node_gates'

opts = {}
begin
  OptionParser.new do |p|
    p.on('--work DIR') { |v| opts[:work] = v }
    p.on('--write-template', 'add empty sign-off entries for non-PASS checks') { opts[:template] = true }
  end.parse!
  raise OptionParser::MissingArgument, '--work' unless opts[:work]
rescue OptionParser::ParseError => e
  warn "usage error: #{e.message}"
  exit 2
end
work = File.expand_path(opts[:work])
puts "wrote #{NodeGates.signoff_template(work)}" if opts[:template]
ok, lines = NodeGates.assert_parity(work)
lines.each { |l| ok ? puts(l) : warn(l) }
exit ok ? 0 : 1
