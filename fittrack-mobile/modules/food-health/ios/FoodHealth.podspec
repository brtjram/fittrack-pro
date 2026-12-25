Pod::Spec.new do |s|
  s.name           = 'FoodHealth'
  s.version        = '1.0.0'
  s.summary        = 'Writes logged food to Apple Health'
  s.description    = 'Saves, replaces and deletes dietary samples in Apple Health by food log entry id'
  s.license        = 'UNLICENSED'
  s.author         = 'FitTrack Pro'
  s.homepage       = 'https://myfittrack.pro'
  s.platforms      = { :ios => '15.1' }
  s.swift_version  = '5.4'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks     = 'HealthKit'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = '**/*.{h,m,swift}'
end
