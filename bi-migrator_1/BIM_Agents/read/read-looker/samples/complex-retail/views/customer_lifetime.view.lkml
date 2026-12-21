# Persisted SQL derived table with a templated filter and a datagroup trigger.
view: customer_lifetime {
  derived_table: {
    sql:
      SELECT o.CUSTOMER_KEY,
             SUM(o.NET_REVENUE)      AS LIFETIME_REVENUE,
             COUNT(DISTINCT o.ORDER_ID) AS LIFETIME_ORDERS,
             MIN(o.ORDER_DATE)       AS FIRST_ORDER_DATE
      FROM DEMO_DB.DEMO.ORDER_FACT o
      JOIN DEMO_DB.DEMO.CUSTOMER_DIM c ON o.CUSTOMER_KEY = c.CUSTOMER_KEY
      WHERE {% condition order_fact.region_filter %} c.REGION {% endcondition %}
      GROUP BY 1 ;;
    datagroup_trigger: retail_default_datagroup
    indexes: ["CUSTOMER_KEY"]
  }

  dimension: customer_key {
    primary_key: yes
    hidden: yes
    type: number
    sql: ${TABLE}.CUSTOMER_KEY ;;
  }

  dimension: lifetime_revenue { type: number  sql: ${TABLE}.LIFETIME_REVENUE ;;  value_format_name: usd }
  dimension: lifetime_orders  { type: number  sql: ${TABLE}.LIFETIME_ORDERS ;; }

  dimension: lifetime_tier {
    type: tier
    tiers: [0, 1000, 5000, 20000]
    style: relational
    sql: ${lifetime_revenue} ;;
  }

  dimension_group: first_order {
    type: time
    timeframes: [date, month, year]
    datatype: date
    sql: ${TABLE}.FIRST_ORDER_DATE ;;
  }

  measure: avg_lifetime_revenue {
    type: average
    sql: ${lifetime_revenue} ;;
    value_format_name: usd
  }
}

# Native derived table (explore_source) aggregating the fact by region + year.
view: regional_targets {
  derived_table: {
    explore_source: order_fact {
      column: region { field: customer_dim.region }
      column: year { field: order_date.year }
      column: prior_year_revenue { field: order_fact.total_net_revenue }
      filters: [order_fact.order_status: "COMPLETE"]
    }
  }

  dimension: region { type: string  sql: ${TABLE}.region ;; }
  dimension: year   { type: number  sql: ${TABLE}.year ;; }
  dimension: prior_year_revenue { type: number  sql: ${TABLE}.prior_year_revenue ;; }
}
