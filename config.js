// Weigh Station settings shared by every phone/tablet that opens the app.
// Each device can still override these in the app's Settings.
window.APP_CONFIG = {
  // Leave empty when this folder is on a PUBLIC GitHub repo: anyone with the link could write to
  // your sheet. Instead paste the link once per device in the app's Settings.
  sheetUrl: "",
  // Weighings required per product
  targetWeighings: 5,
  // Choices for the packaging_level column
  packagingLevels: ["each", "inner", "case"]
};
