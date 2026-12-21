# Shared read-side helpers for the Domo discovery scripts (domo-discover.rb):
# page-layout geometry merging and PDP policy extraction. Pure functions, no
# network access, nothing written anywhere.

# Ruby 2.6 floor (macOS system ruby): this file uses a 2.7+ Enumerable
# method. Polyfilled rather than rewritten — see ruby_compat.rb.
require_relative 'ruby_compat'
module DomoUtil
  module_function

  # C9: extract Domo PDP (personalized data permission) policies from a DataSet
  # metadata object (fetched with parts=core,permission). Returns [] when none —
  # downstream consumers must warn, never silently drop row-level security.
  def detect_pdp(dataset)
    perm = dataset['permission'] || dataset['pdp'] || {}
    (perm['policies'] || []).map do |p|
      { 'id' => p['id'].to_s, 'name' => (p['name'] || p['id']).to_s,
        'predicates' => Array(p['predicates']) }
    end
  end

  # Merge Domo page-layout geometry onto each card record by id — ports
  # domo-capture-visuals.rb's normalize_layout coordinate extraction so
  # domo-discover.rb's --pages path (not just the OPTIONAL capture-visuals
  # script) hands downstream layout real geometry instead of forcing it to
  # auto-stack every card.
  #
  # Bug 5 (P0, refs/live-validation-2026-07-30.md): CLASSIC Domo pages carry NO
  # x/y/w/h pixel geometry anywhere. What a live `GET
  # /api/content/v3/stacks/{pageId}/cards` response (Domo.cards_for_page, the
  # PRIMARY card-enumeration route — see domo-discover.rb's
  # enumerate_page_cards) actually gives you for layout is:
  #
  #   sizes[]       = [{"id"=>"<cardId>", "size"=>"medium"}, ...]
  #                   — a T-SHIRT-SIZE TOKEN per card (small/medium/large/...),
  #                   NOT pixels or a column span number.
  #   collections[] = [{"id"=>.., "title"=>"Section Name", "description"=>..,
  #                      "minimized"=>false, "cardIndices"=>[0,1,2,3]}, ...]
  #                   — titled sections that group cards BY INDEX into the
  #                   stacks response's OWN `cards[]` array (NOT by card id).
  #                   An API-created page has collections: [] and just an
  #                   ordered `sizes[]` entry per card — no sections at all.
  #
  # This method merges THREE kinds of geometry onto each card record by id, and
  # keeps them independent so any can be present, absent, or combined:
  #
  #   - legacy 'x'/'y'/'w'/'h' (mason / Domo-App pages, pixel-ish grid coords)
  #     — sourced from `page_layout`, UNCHANGED behavior from before this fix.
  #   - 'x'/'y'/'w'/'h' can ALSO come from the newer pageLayoutV4 pass (Track C,
  #     refs/page-layout-v4.md), sourced from `stacks['pageLayoutV4']` via
  #     `merge_pagelayoutv4_geometry` — scaled ×0.4 from Domo's 60-wide grid.
  #     It is the more authoritative source and runs LAST among the two geometry
  #     passes, so when both are present it wins outright (all 4 keys set
  #     atomically together, never partially) over legacy `page_layout` geometry
  #     for the same card id.
  #   - '_size'        — the T-shirt token, from `stacks['sizes']`, keyed by
  #                       card id.
  #   - '_collection'  — {'id','title','index'} for the collection (if any)
  #                       this card falls in. `cardIndices` indexes the
  #                       response's visual `sizes[]` sequence; the analyzer
  #                       `cards[]`/definition-fetch order can differ wildly
  #                       (field run: 26/29 cards assigned to the wrong section
  #                       when those arrays were assumed identical). Omitted (never
  #                       defaulted) when the card's index isn't inside any
  #                       collection's `cardIndices` (e.g. collections: [] on
  #                       an API-created page).
  #   - '_pageOrder'   — that visual sizes[] index, ALWAYS attached whenever
  #                       `stacks` is given (regardless of collection
  #                       membership), so the layout builder has an explicit
  #                       ordering signal even on a page with zero collections.
  #
  # Downstream layout consumers use all of this — this method only DEFINES and
  # documents the shape on discovery's output; it does not lay anything out
  # itself.
  #
  # Pure/side-effect-free in all three passes: returns a NEW array; a card with
  # no matching entry in a given source is left unchanged by that source's pass
  # — 'x'/'y'/'w'/'h' are OMITTED, never defaulted to 0 (0 is a valid top-left
  # coordinate and must not be confused with "unknown").
  def merge_geometry(cards, page_layout, stacks: nil)
    out = Array(cards)
    out = merge_xywh_geometry(out, page_layout)
    out = merge_pagelayoutv4_geometry(out, stacks)
    out = merge_stacks_geometry(out, stacks)
    out
  end

  # --- pageLayoutV4 pass (v4-inline pages) — Track C, refs/page-layout-v4.md ---
  # stacks['pageLayoutV4'] (present once Domo.cards_for_page sends
  # includeV4PageLayouts=true — see domo_rest.rb) carries two arrays that must
  # be joined on contentKey: 'content' maps contentKey -> cardId (HEADER
  # entries carry a 'text' field and NO cardId — they're section dividers, not
  # cards, and are skipped here by the `next unless c['cardId']` guard).
  # 'standard.template' maps contentKey -> x/y/width/height on Domo's 60-wide
  # grid ('compact' is the 12-wide mobile grid — unused). PAGE_BREAK entries
  # appear in 'standard.template' with no 'content' counterpart at all and are
  # skipped the same way every unmatched contentKey is (`next unless card_id`).
  # Domo's 60-wide grid is scaled x0.4 to a 24-wide grid. Consumers that use
  # x/y/w/h as relative percentages of their own page's max are unaffected by
  # this scale factor; the 24-wide units match what was verified live.
  def merge_pagelayoutv4_geometry(cards, stacks)
    v4 = stacks.is_a?(Hash) ? stacks['pageLayoutV4'] : nil
    return cards unless v4.is_a?(Hash)

    content_map = {}
    Array(v4['content']).each do |c|
      next unless c.is_a?(Hash) && c['cardId']
      content_map[c['contentKey'].to_s] = c['cardId'].to_s
    end
    return cards if content_map.empty?

    geom_by_id = {}
    Array(v4.dig('standard', 'template')).each do |t|
      next unless t.is_a?(Hash)
      card_id = content_map[t['contentKey'].to_s]
      next unless card_id
      next if [t['x'], t['y'], t['width'], t['height']].any?(&:nil?)
      geom_by_id[card_id] = {
        'x' => (t['x'].to_f     * 0.4).round(2),
        'y' => (t['y'].to_f     * 0.4).round(2),
        'w' => (t['width'].to_f  * 0.4).round(2),
        'h' => (t['height'].to_f * 0.4).round(2),
      }
    end

    cards.map do |card|
      next card unless card.is_a?(Hash)
      geom = geom_by_id[card['id'].to_s]
      geom ? card.merge(geom) : card
    end
  end

  # Preserve the non-card content PageLayoutV4 exposes. HEADER and PAGE_BREAK
  # are real authored page semantics, not phantom cards: they are recorded as
  # `header` / `page-break` layout items at this geometry so a writer can
  # reproduce text headers and page breaks. Unknown v4 template
  # types stay out until their meaning is grounded.
  def pagelayoutv4_content(stacks, page_id)
    v4 = stacks.is_a?(Hash) ? stacks['pageLayoutV4'] : nil
    return [] unless v4.is_a?(Hash)

    content_by_key = Array(v4['content']).each_with_object({}) do |content, out|
      out[content['contentKey'].to_s] = content if content.is_a?(Hash)
    end
    Array(v4.dig('standard', 'template')).filter_map do |template|
      next unless template.is_a?(Hash)
      type = template['type'].to_s.upcase
      next unless %w[HEADER PAGE_BREAK].include?(type)
      next if [template['x'], template['y'], template['width'], template['height']].any?(&:nil?)

      key = template['contentKey'].to_s
      source = content_by_key[key] || {}
      slug_type = type.downcase.tr('_', '-')
      {
        'id' => "domo-layout-#{page_id}-#{slug_type}-#{key}".gsub(/[^a-zA-Z0-9_-]/, '-')[0, 64],
        'type' => slug_type,
        'text' => source['text'],
        'x' => (template['x'].to_f * 0.4).round(2),
        'y' => (template['y'].to_f * 0.4).round(2),
        'w' => (template['width'].to_f * 0.4).round(2),
        'h' => (template['height'].to_f * 0.4).round(2)
      }.compact
    end
  end

  # --- x/y/w/h pass (mason / Domo-App pages) — unchanged from before Bug 5 --
  def merge_xywh_geometry(cards, page_layout)
    return cards unless page_layout.is_a?(Hash)

    raw_cards = page_layout['cards'] || []
    geom_by_id = {}
    Array(raw_cards).each do |c|
      next unless c.is_a?(Hash)
      id = c['id'] || c['cardId'] || c['urn']
      next unless id
      geom = c['layout'].is_a?(Hash) ? c['layout'] : c # geometry sometimes nested under "layout"
      geom_by_id[id.to_s] = {
        'x' => geom['x']     || geom['col']    || geom['gridX'],
        'y' => geom['y']     || geom['row']    || geom['gridY'],
        'w' => geom['w']     || geom['width']  || geom['colSpan'] || geom['sizeX'],
        'h' => geom['h']     || geom['height'] || geom['rowSpan'] || geom['sizeY'],
      }
    end

    cards.map do |card|
      next card unless card.is_a?(Hash)
      geom = geom_by_id[card['id'].to_s]
      next card unless geom
      coords = geom.each_with_object({}) { |(k, v), h| h[k] = v.to_i unless v.nil? }
      coords.empty? ? card : card.merge(coords)
    end
  end

  # --- sizes[] / collections[] pass (classic pages) — Bug 5 -----------------
  def merge_stacks_geometry(cards, stacks)
    return cards unless stacks.is_a?(Hash)

    size_by_id = {}
    ordered_ids = []
    Array(stacks['sizes']).each do |s|
      next unless s.is_a?(Hash) && s['id']
      id = s['id'].to_s
      ordered_ids << id
      size_by_id[id] = s['size']
    end
    if ordered_ids.empty?
      ordered_ids = Array(cards).each_with_object([]) do |card, out|
        out << card['id'].to_s if card.is_a?(Hash) && card['id']
      end
    end
    order_by_id = ordered_ids.each_with_index.to_h

    collection_by_id = {}
    Array(stacks['collections']).each do |col|
      next unless col.is_a?(Hash)
      Array(col['cardIndices']).each do |idx|
        card_id = ordered_ids[idx.to_i]
        next unless card_id
        collection_by_id[card_id] = {
          'id' => col['id'], 'title' => col['title'], 'index' => idx.to_i
        }
      end
    end

    cards.each_with_index.map do |card, idx|
      next card unless card.is_a?(Hash)
      extra = {}
      card_id = card['id'].to_s
      size = size_by_id[card_id]
      extra['_size'] = size if size
      coll = collection_by_id[card_id]
      extra['_collection'] = coll if coll
      extra['_pageOrder'] = order_by_id.fetch(card_id, idx)
      extra.empty? ? card : card.merge(extra)
    end
  end
end
