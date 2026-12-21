view: product_dim {
  sql_table_name: DEMO_DB.DEMO.PRODUCT_DIM ;;

  dimension: product_key {
    primary_key: yes
    hidden: yes
    type: number
    sql: ${TABLE}.PRODUCT_KEY ;;
  }

  dimension: product_name { type: string  sql: ${TABLE}.PRODUCT_NAME ;; }
  dimension: category     { type: string  sql: ${TABLE}.CATEGORY ;;  drill_fields: [sub_category, product_name] }
  dimension: sub_category { type: string  sql: ${TABLE}.SUB_CATEGORY ;;  group_label: "Hierarchy" }
  dimension: list_price   { type: number  sql: ${TABLE}.LIST_PRICE ;;  value_format: "$#,##0.00" }

  dimension: price_band {
    type: string
    sql: CASE WHEN ${list_price} >= 500 THEN 'Premium'
              WHEN ${list_price} >= 100 THEN 'Mid'
              ELSE 'Value' END ;;
  }

  measure: product_count {
    type: count
  }

  measure: avg_list_price {
    type: average
    sql: ${list_price} ;;
    value_format: "$#,##0.00"
  }
}
