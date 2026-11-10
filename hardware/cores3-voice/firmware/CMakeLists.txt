# Replaces the upstream openai_demo CMakeLists on every build.
# The OpenAI API key is not compiled into the firmware.
cmake_minimum_required(VERSION 3.5)

include($ENV{IDF_PATH}/tools/cmake/project.cmake)

list(APPEND EXTRA_COMPONENT_DIRS "../common")

if(NOT DEFINED ENV{CHEF_COMPANION_URL})
  message(FATAL_ERROR "Env variable CHEF_COMPANION_URL must be set")
endif()
if(NOT DEFINED ENV{CHEF_DEVICE_TOKEN})
  message(FATAL_ERROR "Env variable CHEF_DEVICE_TOKEN must be set")
endif()

add_compile_definitions(CHEF_COMPANION_URL="$ENV{CHEF_COMPANION_URL}")
add_compile_definitions(CHEF_DEVICE_TOKEN="$ENV{CHEF_DEVICE_TOKEN}")

project(openai_demo)
