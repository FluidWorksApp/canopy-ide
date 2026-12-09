// View is a closed command surface. Metadata names are explicit; never infer
// read safety from HTTP POST, a command prefix, or caller-supplied parameters.
export const READ_ONLY_NATIVE=new Set(['store_load','store_changes','host_capabilities','fs_read_dir','fs_read_file','fs_read_range','fs_stat','fs_stat_many','fs_link_probe','fs_list_files','fs_search','git_head_content','git_log','git_commit_detail','git_commit_patch','git_branch_commits','git_branch_patch','git_repos','git_status','git_repo_status','git_branches','git_worktrees','git_diff','git_remote_url','git_branch_current','workspace_metrics','workspace_activity','terminal_governor_status','instance_id','relay_status','agent_health_report','pty_metadata_get','pty_output','opencode_session_stats','claude_session_stats','agent_usage','plan_usage','session_digests','agent_session_summaries','session_history','profiles_list','profile_accounts','notes_list','notes_due','research_list','task_list_history','pr_watch_list','instructions_scan','instructions_read','model_catalog','probe_http_readiness']);
export function authorizeNativeRead(command){if(typeof command!=='string'||!READ_ONLY_NATIVE.has(command))throw Error('Forbidden');}
// A viewer was shown the workspace, not the machine. Where the host reads an
// agent's scratch file for the workspace's owner (scratch-files.mjs), a
// viewer's read stays inside the workspace folder. The gateway stamps this on
// after authorizing; whatever the caller sent under that name is overwritten.
const WORKSPACE_ONLY=new Set(['fs_read_file','fs_stat','fs_stat_many','fs_link_probe']);
export function viewerNativePayload(payload){
 authorizeNativeRead(payload?.command);
 if(!WORKSPACE_ONLY.has(payload.command))return payload;
 return {...payload,args:{...(payload.args&&typeof payload.args==='object'&&!Array.isArray(payload.args)?payload.args:{}),workspaceOnly:true}};
}
