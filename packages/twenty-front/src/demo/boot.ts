// Imported first from index.tsx so the mock is in place before any other module reads storage or calls fetch.
import { installDemoApi } from './installDemoApi';

if (import.meta.env.REACT_APP_DEMO === 'true') {
  installDemoApi();
}
