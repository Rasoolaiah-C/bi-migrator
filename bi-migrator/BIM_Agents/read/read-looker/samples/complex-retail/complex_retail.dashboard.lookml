- dashboard: complex_retail_overview
  title: Complex Retail Overview
  layout: newspaper
  preferred_viewer: dashboards-next
  refresh: 1 hour
  description: "Worst-case dashboard: parameter listeners, pivots, table calcs, filters per tile, text and button tiles"

  filters:
  - name: Order Date
    title: Order Date
    type: date_filter
    default_value: 90 days
    model: complex_retail
    explore: order_fact
    field: order_fact.order_date

  - name: Region
    title: Region
    type: field_filter
    default_value: "West,East"
    allow_multiple_values: true
    model: complex_retail
    explore: order_fact
    field: customer_dim.region

  - name: Category
    title: Category
    type: field_filter
    allow_multiple_values: true
    model: complex_retail
    explore: order_fact
    field: product_dim.category
    ui_config:
      type: dropdown_menu
      display: inline

  - name: Metric
    title: Metric
    type: field_filter
    default_value: revenue
    model: complex_retail
    explore: order_fact
    field: order_fact.metric_selector

  - name: Big Order Threshold
    title: Big Order Threshold
    type: field_filter
    default_value: "500"
    model: complex_retail
    explore: order_fact
    field: order_fact.big_order_threshold

  - name: Status
    title: Status
    type: field_filter
    default_value: "-CANCELLED"
    allow_multiple_values: true
    model: complex_retail
    explore: order_fact
    field: order_fact.order_status

  elements:
  - name: Headline
    type: text
    title_text: "Retail performance"
    subtitle_text: "Net of returns, completed orders only"
    body_text: "Use the **Metric** selector to switch the trend and breakdown tiles."
    row: 0
    col: 0
    width: 24
    height: 2

  - name: Net Revenue
    title: Net Revenue
    model: complex_retail
    explore: order_fact
    type: single_value
    fields: [order_fact.total_net_revenue, order_fact.order_month]
    sorts: [order_fact.order_month desc]
    limit: 2
    comparison_type: change
    comparison_reverse_colors: false
    show_comparison: true
    show_comparison_label: true
    comparison_label: "vs prior month"
    listen:
      Order Date: order_fact.order_date
      Region: customer_dim.region
      Category: product_dim.category
      Status: order_fact.order_status
    row: 2
    col: 0
    width: 6
    height: 4

  - name: Orders
    title: Orders
    model: complex_retail
    explore: order_fact
    type: single_value
    fields: [order_fact.order_count]
    filters:
      order_fact.order_status: "COMPLETE,SHIPPED"
    listen:
      Order Date: order_fact.order_date
      Region: customer_dim.region
      Category: product_dim.category
    row: 2
    col: 6
    width: 6
    height: 4

  - name: Avg Order Value
    title: Avg Order Value
    model: complex_retail
    explore: order_fact
    type: single_value
    fields: [order_fact.average_order_value]
    listen:
      Order Date: order_fact.order_date
      Region: customer_dim.region
    row: 2
    col: 12
    width: 6
    height: 4

  - name: Return Rate
    title: Return Rate
    model: complex_retail
    explore: order_fact
    type: single_value
    fields: [order_fact.return_rate]
    listen:
      Order Date: order_fact.order_date
      Region: customer_dim.region
    row: 2
    col: 18
    width: 6
    height: 4

  - name: Selected Metric by Month and Channel
    title: Selected Metric by Month and Channel
    model: complex_retail
    explore: order_fact
    type: looker_line
    fields: [order_fact.order_month, order_fact.order_channel, order_fact.selected_metric]
    pivots: [order_fact.order_channel]
    fill_fields: [order_fact.order_month]
    sorts: [order_fact.order_month, order_fact.order_channel]
    limit: 500
    column_limit: 50
    stacking: ""
    show_value_labels: false
    series_types: {}
    listen:
      Order Date: order_fact.order_date
      Region: customer_dim.region
      Category: product_dim.category
      Metric: order_fact.metric_selector
    row: 6
    col: 0
    width: 12
    height: 8

  - name: Revenue vs Target by Region
    title: Revenue vs Target by Region
    model: complex_retail
    explore: order_fact
    type: looker_column
    fields: [customer_dim.region, order_fact.total_net_revenue, order_fact.revenue_yoy_pct]
    sorts: [order_fact.total_net_revenue desc]
    limit: 20
    stacking: normal
    show_totals: true
    y_axes: [{label: "Revenue", orientation: left, series: [{id: order_fact.total_net_revenue, name: Net Revenue, axisId: order_fact.total_net_revenue}]},
             {label: "YoY %", orientation: right, series: [{id: order_fact.revenue_yoy_pct, name: YoY %, axisId: order_fact.revenue_yoy_pct}]}]
    series_types:
      order_fact.revenue_yoy_pct: line
    listen:
      Order Date: order_fact.order_date
      Region: customer_dim.region
    row: 6
    col: 12
    width: 12
    height: 8

  - name: Revenue by Category and Price Band
    title: Revenue by Category and Price Band
    model: complex_retail
    explore: order_fact
    type: looker_bar
    fields: [product_dim.category, product_dim.price_band, order_fact.total_net_revenue]
    pivots: [product_dim.price_band]
    sorts: [order_fact.total_net_revenue desc 0]
    limit: 50
    stacking: percent
    listen:
      Order Date: order_fact.order_date
      Region: customer_dim.region
      Category: product_dim.category
    row: 14
    col: 0
    width: 8
    height: 8

  - name: Channel Mix
    title: Channel Mix
    model: complex_retail
    explore: order_fact
    type: looker_pie
    fields: [order_fact.channel_group, order_fact.order_count]
    sorts: [order_fact.order_count desc]
    limit: 10
    value_labels: labels
    label_type: labPer
    listen:
      Order Date: order_fact.order_date
      Region: customer_dim.region
    row: 14
    col: 8
    width: 8
    height: 8

  - name: Big Orders Share by Tier
    title: Big Orders Share by Tier
    model: complex_retail
    explore: order_fact
    type: looker_area
    fields: [order_fact.order_week, order_fact.amount_tier, order_fact.big_order_share]
    pivots: [order_fact.amount_tier]
    fill_fields: [order_fact.order_week]
    sorts: [order_fact.order_week]
    limit: 500
    listen:
      Order Date: order_fact.order_date
      Big Order Threshold: order_fact.big_order_threshold
    row: 14
    col: 16
    width: 8
    height: 8

  - name: Top Products
    title: Top Products
    model: complex_retail
    explore: order_fact
    type: looker_grid
    fields: [product_dim.product_name, product_dim.category, order_fact.total_net_revenue, order_fact.total_units, order_fact.margin_pct, order_fact.order_count]
    sorts: [order_fact.total_net_revenue desc]
    limit: 25
    total: true
    show_row_numbers: true
    dynamic_fields:
    - table_calculation: revenue_share
      label: Revenue Share
      expression: "${order_fact.total_net_revenue} / sum(${order_fact.total_net_revenue})"
      value_format_name: percent_1
      _kind_hint: measure
      _type_hint: number
    - table_calculation: running_revenue
      label: Running Revenue
      expression: "running_total(${order_fact.total_net_revenue})"
      value_format_name: usd
      _kind_hint: measure
      _type_hint: number
    - table_calculation: rank
      label: Rank
      expression: "rank(${order_fact.total_net_revenue}, ${order_fact.total_net_revenue})"
      _kind_hint: measure
      _type_hint: number
    - table_calculation: units_delta
      label: Units vs Previous
      expression: "${order_fact.total_units} - offset(${order_fact.total_units}, 1)"
      _kind_hint: measure
      _type_hint: number
    hidden_fields: [order_fact.order_count]
    conditional_formatting:
    - type: along a scale...
      value: null
      background_color: null
      font_color: null
      color_application:
        collection_id: legacy
        palette_id: legacy_diverging1
      bold: false
      italic: false
      strikethrough: false
      fields: [order_fact.margin_pct]
    listen:
      Order Date: order_fact.order_date
      Region: customer_dim.region
      Category: product_dim.category
    row: 22
    col: 0
    width: 16
    height: 10

  - name: Ship Lag vs Revenue
    title: Ship Lag vs Revenue
    model: complex_retail
    explore: order_fact
    type: looker_scatter
    fields: [customer_dim.customer_name, order_fact.avg_line_value, order_fact.total_net_revenue, order_fact.order_count]
    sorts: [order_fact.total_net_revenue desc]
    limit: 200
    size_by_field: order_fact.order_count
    listen:
      Order Date: order_fact.order_date
      Region: customer_dim.region
    row: 22
    col: 16
    width: 8
    height: 10

  - name: Revenue by State
    title: Revenue by State
    model: complex_retail
    explore: order_fact
    type: looker_map
    fields: [customer_dim.region, order_fact.total_net_revenue]
    sorts: [order_fact.total_net_revenue desc]
    limit: 60
    map_plot_mode: automagic_heatmap
    listen:
      Order Date: order_fact.order_date
    row: 32
    col: 0
    width: 12
    height: 8

  - name: Returns by Reason
    title: Returns by Reason
    model: complex_retail
    explore: returns
    type: looker_grid
    fields: [returns.reason, returns.return_count, returns.total_return_amount]
    sorts: [returns.return_count desc]
    limit: 10
    filter_expression: "${returns.total_return_amount} > 0"
    listen:
      Order Date: order_fact.order_date
    row: 32
    col: 12
    width: 12
    height: 8

  - name: Open CRM
    type: button
    rich_content_json: '{"text":"Open CRM","description":"","newTab":true,"alignment":"center","size":"medium","style":"FILLED","color":"#1A73E8","href":"https://crm.example.com"}'
    row: 40
    col: 0
    width: 4
    height: 2
