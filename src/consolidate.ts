import { IssuesLog } from './issues.js';

// Entry point. No business logic yet — modules will be wired in here one by one.
const issues = new IssuesLog();

const path = issues.write();
console.log(`Issues written to ${path}`, issues.counts());
