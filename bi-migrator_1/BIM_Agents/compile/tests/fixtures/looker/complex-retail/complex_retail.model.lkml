connection: "snowflake_demo"

include: "views/*.view.lkml"

datagroup: retail_default_datagroup {
  sql_trigger: SELECT MAX(LOAD_TS) FROM DEMO_DB.DEMO.ETL_LOG ;;
  max_cache_age: "24 hours"
}

persist_with: retail_default_datagroup

access_grant: can_see_margin {
  user_attribute: department
  allowed_values: ["finance", "exec"]
}

explore: order_fact {
  label: "Retail Orders"
  description: "Order lines joined to customer, product, dates (role-played) and returns"
  from: order_fact_ext
  view_name: order_fact

  sql_always_where: ${order_fact.order_status} <> 'TEST' ;;
  always_filter: {
    filters: [order_fact.order_date: "2 years"]
  }
  access_filter: {
    field: customer_dim.region
    user_attribute: allowed_region
  }
  fields: [ALL_FIELDS*, -customer_dim.ssn_hash]

  join: customer_dim {
    type: left_outer
    relationship: many_to_one
    sql_on: ${order_fact.customer_key} = ${customer_dim.customer_key} ;;
  }

  join: product_dim {
    type: left_outer
    relationship: many_to_one
    sql_on: ${order_fact.product_key} = ${product_dim.product_key} ;;
  }

  join: order_date {
    from: date_dim
    view_label: "Order Date"
    type: left_outer
    relationship: many_to_one
    sql_on: ${order_fact.order_date_key} = ${order_date.date_key} ;;
  }

  join: ship_date {
    from: date_dim
    view_label: "Ship Date"
    type: left_outer
    relationship: many_to_one
    sql_on: ${order_fact.ship_date_key} = ${ship_date.date_key} ;;
  }

  join: returns {
    type: left_outer
    relationship: one_to_many
    sql_on: ${order_fact.order_id} = ${returns.order_id} ;;
  }

  join: customer_lifetime {
    type: left_outer
    relationship: many_to_one
    sql_on: ${order_fact.customer_key} = ${customer_lifetime.customer_key} ;;
  }

  join: regional_targets {
    type: left_outer
    relationship: many_to_one
    sql_on: ${customer_dim.region} = ${regional_targets.region}
      AND ${order_date.year} = ${regional_targets.year} ;;
  }
}

explore: returns {
  label: "Returns"
  hidden: yes
  join: order_fact {
    type: inner
    relationship: many_to_one
    sql_on: ${returns.order_id} = ${order_fact.order_id} ;;
  }
}
