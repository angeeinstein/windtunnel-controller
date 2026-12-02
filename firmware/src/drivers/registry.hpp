// Driver factory: driver name -> instance. The static self-description of
// each driver lives in core/catalog.cpp; every catalogue entry must have a
// factory here (checked at boot).
#pragma once

#include <memory>
#include <string>

#include "driver.hpp"

namespace wt::registry {

std::unique_ptr<Driver> create(const std::string& driver);
// Logs an error for catalogue entries without a factory (development aid).
void self_check();

}  // namespace wt::registry
