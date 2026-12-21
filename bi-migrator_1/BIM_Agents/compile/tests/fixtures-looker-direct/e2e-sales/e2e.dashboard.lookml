- dashboard: e2e_sales
  title: E2E Sales
  layout: newspaper
  filters:
  - name: Region
    title: Region
    type: field_filter
    model: e2e
    explore: orders
    field: customers.region
    default_value: "East,West"
  elements:
  - name: kpi_total
    title: Total Amount
    model: e2e
    explore: orders
    type: single_value
    fields: [orders.total_amount]
    listen:
      Region: customers.region
    row: 0
    col: 0
    width: 6
    height: 4
  - name: by_region
    title: Amount by Region
    model: e2e
    explore: orders
    type: looker_column
    fields: [customers.region, orders.total_amount, orders.count]
    row: 0
    col: 6
    width: 18
    height: 8
  - name: by_channel
    title: Channel Detail
    model: e2e
    explore: orders
    type: table
    fields: [orders.channel, orders.unique_customers, orders.revenue_per_order, orders.completed_amount, orders.open_share, orders.total_units]
    filters:
      orders.status: "-cancelled"
    listen:
      Region: customers.region
    row: 8
    col: 0
    width: 12
    height: 8
  - name: region_status
    title: Region x Status
    model: e2e
    explore: orders
    type: table
    fields: [customers.region, orders.status, orders.total_amount]
    pivots: [orders.status]
    row: 8
    col: 12
    width: 12
    height: 8
  - name: monthly
    title: Monthly Amount
    model: e2e
    explore: orders
    type: looker_line
    fields: [orders.created_month, orders.total_amount, orders.avg_amount]
    row: 16
    col: 0
    width: 12
    height: 8
  - name: segments
    title: Customers by Segment
    model: e2e
    explore: orders
    type: table
    fields: [customers.segment, customers.customer_count, orders.big_orders]
    row: 16
    col: 12
    width: 12
    height: 8
  - name: bands
    title: Size Bands
    model: e2e
    explore: orders
    type: looker_bar
    fields: [orders.size_band, orders.is_big, orders.count, orders.max_amount]
    filters:
      orders.amount: ">=10"
    row: 24
    col: 0
    width: 12
    height: 8
  - name: by_year_category
    title: Year x Category
    model: e2e
    explore: orders
    type: table
    fields: [orders.created_year, products.category, orders.total_amount]
    filters:
      products.category: "Toys,Books"
    row: 24
    col: 12
    width: 12
    height: 8
