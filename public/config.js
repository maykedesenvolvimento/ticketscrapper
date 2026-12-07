// Runtime configuration for CTICPTU dashboard (Firebase Hosting + AWS Lambda Function URL).
// Leave apiBaseUrl empty for local NestJS server (same-origin /tickets).
// In production (Firebase Hosting), set apiBaseUrl to the AWS Lambda Function URL, e.g.:
//   apiBaseUrl: 'https://<function-id>.lambda-url.sa-east-1.on.aws'
window.CTICPTU_CONFIG = {
  apiBaseUrl: '',
};
