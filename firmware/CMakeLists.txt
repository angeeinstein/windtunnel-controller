cmake_minimum_required(VERSION 3.16)
# Firmware version = firmware/VERSION (reported as fw.version in hello).
file(STRINGS "${CMAKE_CURRENT_LIST_DIR}/VERSION" PROJECT_VER LIMIT_COUNT 1)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
# One lock file of the managed components per chip (dependencies.lock.esp32s3, ...):
# the component manager records the chip in it, so a shared file would be rewritten
# by every build for another chip.
idf_build_set_property(DEPENDENCIES_LOCK "${CMAKE_CURRENT_LIST_DIR}/dependencies.lock.${IDF_TARGET}")
project(windtunnel-node)
