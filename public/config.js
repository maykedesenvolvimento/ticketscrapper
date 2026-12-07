// Runtime configuration for CTICPTU dashboard (Firebase Hosting + AWS Lambda Function URL).
// Uses same-origin (/tickets) on localhost and the AWS Lambda Function URL in production.
(function () {
  var isLocal =
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1';
  window.CTICPTU_CONFIG = {
    apiBaseUrl: isLocal
      ? ''
      : 'https://5ihj2cq56mcnohqkbz64ih5zu40ymqxe.lambda-url.sa-east-1.on.aws',
  };
})();
