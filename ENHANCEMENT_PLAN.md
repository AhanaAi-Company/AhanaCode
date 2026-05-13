# Code Studio Enhancement Plan

## 1. Architectural Improvements
- [ ] **Configurable AhanaFlow Endpoints**: Move `AHANAFLOW_STATE_URL` and `AHANAFLOW_VEC_URL` to VS Code configuration.
- [ ] **Secure Terminal Capture**: Replace `/tmp/cs_term_last.txt` with unique session-based temporary files to prevent collision and security risks.

## 2. Reliability & Safety
- [ ] **Agent Circuit Breaker**: Implement a maximum iteration limit in `processAgentLoop` to prevent infinite token consumption.
- [ ] **Auto-Read on Diff Failure**: Enhance `apply_diff` to automatically trigger a `read_file` when `old_str` mismatches occur.
- [ ] **Filesystem Firewall**: Implement client-side validation for critical `write_to_file` and `mkdir` calls.

## 3. User Experience
- [ ] **Live Status Stream**: Add an Output Channel to show real-time tool execution status.
- [ ] **Interactive Diff Preview**: Implement a mechanism to show VS Code side-by-side diffs before final application.