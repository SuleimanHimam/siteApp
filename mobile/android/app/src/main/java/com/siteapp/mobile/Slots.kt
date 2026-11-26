package com.siteapp.mobile

/**
 * The eight slots a site-app can occupy.
 *
 * Each is an ordinary activity, but AndroidManifest.xml puts each one in its
 * own process and its own task. The process is what separates the storage; the
 * task is what gives the app its own card in the task switcher. Android cannot
 * create either at runtime, so they are declared here rather than generated -
 * adding a ninth app means adding Slot8 and its manifest entry.
 */
class Slot0 : SiteAppActivity()
class Slot1 : SiteAppActivity()
class Slot2 : SiteAppActivity()
class Slot3 : SiteAppActivity()
class Slot4 : SiteAppActivity()
class Slot5 : SiteAppActivity()
class Slot6 : SiteAppActivity()
class Slot7 : SiteAppActivity()
