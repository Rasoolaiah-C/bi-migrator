#!/usr/bin/env ruby
# frozen_string_literal: true
# GATE (review gaps, incl. RLS) — every gap in gaps.json has the user's decision.
# Python twin: assert-gaps-reviewed.py.
#
#   ruby scripts/assert-gaps-reviewed.rb --work WORK [--write-template]
#
# Each gap needs an entry in <WORK>/signoff.json under "gaps" (keyed by the id
# this gate prints) with decision (accepted | fixed-by-hand | deferred |
# recreated), reason, and by (who agreed). --write-template adds an empty entry
# for every unsigned gap (existing entries are kept) — fill it in WITH the user;
# never sign off on their behalf. Canonical copy: shared/scripts/node-gates/.
# Exit 0 pass, 1 fail, 2 usage.
require 'optparse'
require_relative 'lib/node_gates'

opts = {}
begin
  OptionParser.new do |p|
    p.on('--work DIR') { |v| opts[:work] = v }
    p.on('--write-template', 'add empty sign-off entries for unsigned gaps') { opts[:template] = true }
  end.parse!
  raise OptionParser::MissingArgument, '--work' unless opts[:work]
rescue OptionParser::ParseError => e
  warn "usage error: #{e.message}"
  exit 2
end
work = File.expand_path(opts[:work])
puts "wrote #{NodeGates.signoff_template(work)}" if opts[:template]
ok, lines = NodeGates.assert_gaps_reviewed(work)
lines.each { |l| ok ? puts(l) : warn(l) }
exit ok ? 0 : 1
