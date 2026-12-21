view: order_fact {
  sql_table_name: DEMO_DB.DEMO.ORDER_FACT ;;
  label: "Orders"

  set: order_detail {
    fields: [order_id, order_date, customer_dim.customer_name, product_dim.product_name, total_net_revenue]
  }

  parameter: metric_selector {
    label: "Metric"
    type: unquoted
    allowed_value: { label: "Net Revenue"  value: "revenue" }
    allowed_value: { label: "Orders"       value: "orders" }
    allowed_value: { label: "Units"        value: "units" }
    default_value: "revenue"
  }

  parameter: big_order_threshold {
    label: "Big Order Threshold"
    type: number
    default_value: "500"
  }

  filter: region_filter {
    type: string
    suggest_dimension: customer_dim.region
  }

  dimension: pk {
    primary_key: yes
    hidden: yes
    type: string
    sql: ${TABLE}.ORDER_ID || '-' || ${TABLE}.ORDER_LINE ;;
  }

  dimension: order_id {
    type: string
    sql: ${TABLE}.ORDER_ID ;;
    link: {
      label: "Open in CRM"
      url: "https://crm.example.com/orders/{{ value }}"
      icon_url: "https://crm.example.com/favicon.ico"
    }
  }

  dimension: order_line {
    type: number
    sql: ${TABLE}.ORDER_LINE ;;
  }

  dimension: customer_key    { hidden: yes  type: number  sql: ${TABLE}.CUSTOMER_KEY ;; }
  dimension: product_key     { hidden: yes  type: number  sql: ${TABLE}.PRODUCT_KEY ;; }
  dimension: order_date_key  { hidden: yes  type: number  sql: ${TABLE}.ORDER_DATE_KEY ;; }
  dimension: ship_date_key   { hidden: yes  type: number  sql: ${TABLE}.SHIP_DATE_KEY ;; }

  dimension_group: order {
    type: time
    timeframes: [raw, date, week, month, month_name, quarter, year, day_of_week, hour_of_day]
    convert_tz: no
    datatype: date
    sql: ${TABLE}.ORDER_DATE ;;
  }

  dimension_group: ship {
    type: time
    timeframes: [raw, date, month, year]
    datatype: date
    sql: ${TABLE}.SHIP_DATE ;;
  }

  dimension_group: ship_lag {
    type: duration
    intervals: [day, week]
    sql_start: ${order_raw} ;;
    sql_end: ${ship_raw} ;;
  }

  dimension: order_channel {
    type: string
    sql: ${TABLE}.ORDER_CHANNEL ;;
    html: <span style="color: {% if value == 'ONLINE' %}green{% else %}gray{% endif %}">{{ rendered_value }}</span> ;;
  }

  dimension: order_status {
    type: string
    sql: ${TABLE}.ORDER_STATUS ;;
    suggestions: ["COMPLETE", "SHIPPED", "CANCELLED", "RETURNED"]
  }

  dimension: channel_group {
    type: string
    case: {
      when: { sql: ${order_channel} IN ('ONLINE', 'APP') ;;  label: "Digital" }
      when: { sql: ${order_channel} = 'STORE' ;;              label: "Retail" }
      else: "Other"
    }
  }

  dimension: amount_tier {
    type: tier
    tiers: [0, 100, 500, 1000]
    style: integer
    sql: ${net_revenue} ;;
  }

  dimension: is_big_order {
    type: yesno
    sql: ${net_revenue} >= {% parameter big_order_threshold %} ;;
  }

  dimension: is_weekend {
    type: yesno
    sql: DAYOFWEEKISO(${TABLE}.ORDER_DATE) IN (6, 7) ;;
  }

  dimension: net_revenue  { hidden: yes  type: number  sql: ${TABLE}.NET_REVENUE ;; }
  dimension: gross_margin { hidden: yes  type: number  sql: ${TABLE}.NET_REVENUE - ${TABLE}.COST ;;  required_access_grant: [can_see_margin] }
  dimension: quantity     { hidden: yes  type: number  sql: ${TABLE}.QUANTITY ;; }
  dimension: discount_pct { type: number  sql: ${TABLE}.DISCOUNT_PCT ;;  value_format_name: percent_1 }

  dimension: unit_price {
    type: number
    sql: ${net_revenue} / NULLIF(${quantity}, 0) ;;
    value_format_name: usd
  }

  dimension: ship_zip {
    type: zipcode
    sql: ${TABLE}.SHIP_ZIP ;;
  }

  dimension: ship_location {
    type: location
    sql_latitude: ${TABLE}.SHIP_LAT ;;
    sql_longitude: ${TABLE}.SHIP_LON ;;
  }

  measure: total_net_revenue {
    type: sum
    sql: ${net_revenue} ;;
    value_format_name: usd
    drill_fields: [order_detail*]
  }

  measure: total_gross_margin {
    type: sum
    sql: ${gross_margin} ;;
    value_format_name: usd
    required_access_grant: [can_see_margin]
  }

  measure: margin_pct {
    type: number
    sql: ${total_gross_margin} / NULLIF(${total_net_revenue}, 0) ;;
    value_format_name: percent_1
  }

  measure: order_count {
    type: count_distinct
    sql: ${TABLE}.ORDER_ID ;;
  }

  measure: line_count {
    type: count
    drill_fields: [order_detail*]
  }

  measure: completed_revenue {
    type: sum
    sql: ${net_revenue} ;;
    filters: [order_status: "COMPLETE,SHIPPED"]
    value_format_name: usd
  }

  measure: online_order_count {
    type: count_distinct
    sql: ${TABLE}.ORDER_ID ;;
    filters: [order_channel: "ONLINE", is_weekend: "no"]
  }

  measure: total_units {
    type: sum
    sql: ${quantity} ;;
  }

  measure: average_order_value {
    type: number
    sql: ${total_net_revenue} / NULLIF(${order_count}, 0) ;;
    value_format_name: usd
  }

  measure: avg_line_value {
    type: average
    sql: ${net_revenue} ;;
    value_format_name: usd
  }

  measure: median_line_value {
    type: median
    sql: ${net_revenue} ;;
  }

  measure: p90_line_value {
    type: percentile
    percentile: 90
    sql: ${net_revenue} ;;
  }

  measure: revenue_per_customer {
    type: sum_distinct
    sql_distinct_key: ${customer_key} ;;
    sql: ${customer_lifetime.lifetime_revenue} ;;
  }

  measure: last_order_date {
    type: date
    sql: MAX(${order_raw}) ;;
  }

  measure: channels_list {
    type: list
    list_field: order_channel
  }

  measure: big_order_share {
    type: number
    sql: 1.0 * ${big_order_count} / NULLIF(${order_count}, 0) ;;
    value_format_name: percent_1
  }

  measure: big_order_count {
    type: count_distinct
    sql: ${TABLE}.ORDER_ID ;;
    filters: [is_big_order: "yes"]
  }

  measure: selected_metric {
    label: "Selected Metric"
    type: number
    sql: {% if metric_selector._parameter_value == 'revenue' %} ${total_net_revenue}
         {% elsif metric_selector._parameter_value == 'orders' %} ${order_count}
         {% else %} ${total_units} {% endif %} ;;
  }

  measure: revenue_yoy_pct {
    type: number
    sql: (${total_net_revenue} - ${regional_targets.prior_year_revenue}) / NULLIF(${regional_targets.prior_year_revenue}, 0) ;;
    value_format_name: percent_1
  }
}

view: order_fact_ext {
  extends: [order_fact]

  measure: returned_revenue {
    type: sum
    sql: ${net_revenue} ;;
    filters: [order_status: "RETURNED"]
    value_format_name: usd
  }

  measure: return_rate {
    type: number
    sql: ${returns.return_count} / NULLIF(${order_count}, 0) ;;
    value_format_name: percent_1
  }
}
