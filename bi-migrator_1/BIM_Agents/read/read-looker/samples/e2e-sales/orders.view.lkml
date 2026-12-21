view: orders {
  sql_table_name: ORDERS ;;

  dimension: id {
    primary_key: yes
    type: number
    sql: ${TABLE}.ID ;;
  }
  dimension: customer_id {
    hidden: yes
    type: number
    sql: ${TABLE}.CUSTOMER_ID ;;
  }
  dimension: product_id {
    hidden: yes
    type: number
    sql: ${TABLE}.PRODUCT_ID ;;
  }
  dimension: status {
    type: string
    sql: ${TABLE}.STATUS ;;
  }
  dimension: channel {
    type: string
    sql: UPPER(${TABLE}.CHANNEL) ;;
  }
  dimension: amount {
    hidden: yes
    type: number
    sql: ${TABLE}.AMOUNT ;;
  }
  dimension: is_big {
    label: "Is Big Order"
    type: yesno
    sql: ${amount} > 100 ;;
  }
  dimension: size_band {
    case: {
      when: {
        sql: ${amount} >= 200 ;;
        label: "Large"
      }
      when: {
        sql: ${amount} >= 50 ;;
        label: "Medium"
      }
      else: "Small"
    }
  }
  dimension_group: created {
    type: time
    timeframes: [raw, date, month, year]
    sql: ${TABLE}.CREATED_AT ;;
  }

  measure: count {
    label: "Order Count"
    type: count
  }
  measure: total_amount {
    type: sum
    sql: ${amount} ;;
    value_format_name: usd
  }
  measure: avg_amount {
    type: average
    sql: ${amount} ;;
  }
  measure: max_amount {
    type: max
    sql: ${amount} ;;
  }
  measure: total_units {
    type: sum
    sql: ${TABLE}.QUANTITY * 1 ;;
  }
  measure: unique_customers {
    type: count_distinct
    sql: ${customer_id} ;;
  }
  measure: revenue_per_order {
    type: number
    sql: ${total_amount} / NULLIF(${count}, 0) ;;
    value_format_name: usd
  }
  measure: completed_amount {
    type: sum
    sql: ${amount} ;;
    filters: [status: "complete"]
  }
  measure: big_orders {
    type: count
    filters: [is_big: "yes"]
  }
  measure: open_share {
    type: number
    sql: 1.0 * ${completed_amount} / NULLIF(${total_amount}, 0) ;;
    value_format_name: percent_1
  }
}
