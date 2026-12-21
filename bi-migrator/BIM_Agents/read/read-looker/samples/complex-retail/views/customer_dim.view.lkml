view: customer_dim {
  sql_table_name: DEMO_DB.DEMO.CUSTOMER_DIM ;;

  dimension: customer_key {
    primary_key: yes
    hidden: yes
    type: number
    sql: ${TABLE}.CUSTOMER_KEY ;;
  }

  dimension: customer_name {
    type: string
    sql: ${TABLE}.CUSTOMER_NAME ;;
    order_by_field: customer_key
  }

  dimension: region {
    type: string
    sql: ${TABLE}.REGION ;;
    map_layer_name: us_states
  }

  dimension: segment {
    type: string
    sql: COALESCE(${TABLE}.SEGMENT, 'Unknown') ;;
  }

  dimension: ssn_hash {
    hidden: yes
    type: string
    sql: ${TABLE}.SSN_HASH ;;
  }

  dimension_group: signup {
    type: time
    timeframes: [date, month, year]
    datatype: date
    sql: ${TABLE}.SIGNUP_DATE ;;
  }

  dimension: tenure_years {
    type: number
    sql: DATEDIFF('year', ${TABLE}.SIGNUP_DATE, CURRENT_DATE()) ;;
  }

  measure: customer_count {
    type: count_distinct
    sql: ${customer_key} ;;
  }
}

view: +customer_dim {
  dimension: region_group {
    type: string
    sql: CASE WHEN ${region} IN ('West', 'Northwest') THEN 'Pacific' ELSE 'Other' END ;;
  }
}
