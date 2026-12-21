view: returns {
  sql_table_name: DEMO_DB.DEMO.RETURNS ;;

  dimension: return_id   { primary_key: yes  type: string  sql: ${TABLE}.RETURN_ID ;; }
  dimension: order_id    { hidden: yes  type: string  sql: ${TABLE}.ORDER_ID ;; }
  dimension: reason      { type: string  sql: ${TABLE}.REASON ;; }
  dimension: return_amount { hidden: yes  type: number  sql: ${TABLE}.RETURN_AMOUNT ;; }

  dimension_group: returned {
    type: time
    timeframes: [date, month]
    datatype: date
    sql: ${TABLE}.RETURNED_AT ;;
  }

  measure: return_count {
    type: count_distinct
    sql: ${return_id} ;;
  }

  measure: total_return_amount {
    type: sum
    sql: ${return_amount} ;;
    value_format_name: usd
  }
}
