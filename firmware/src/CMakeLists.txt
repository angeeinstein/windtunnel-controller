# The "main" component of the node firmware (PlatformIO uses src/ for it).
file(GLOB_RECURSE NODE_SOURCES "${CMAKE_CURRENT_SOURCE_DIR}/*.cpp")
idf_component_register(
  SRCS ${NODE_SOURCES}
  INCLUDE_DIRS "." "core" "app" "drivers"
  REQUIRES esp_driver_gpio esp_driver_i2c esp_driver_ledc esp_driver_rmt esp_adc esp_wifi esp_netif esp_event
           esp_timer esp_http_client esp_https_ota app_update nvs_flash json lwip mbedtls
           esp_app_format spi_flash esp_partition
)
target_compile_options(${COMPONENT_LIB} PRIVATE -Wall -Wextra -Wno-missing-field-initializers)
