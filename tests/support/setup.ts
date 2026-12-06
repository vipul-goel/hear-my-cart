import { installNetworkBlock } from './network.js';

// Runs before every test file of the workspace: no test may reach a host outside this machine.
installNetworkBlock();
