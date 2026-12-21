view: products {
  sql_table_name: PRODUCTS ;;

  dimension: id {
    primary_key: yes
    hidden: yes
    type: number
    sql: ${TABLE}.ID ;;
  }
  dimension: category {
    type: string
    sql: ${TABLE}.CATEGORY ;;
  }
}
