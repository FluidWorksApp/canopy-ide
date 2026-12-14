import {isAllWorkspaces,setAllWorkspaces,resetAllWorkspacesForTest} from './allMode';
import {act,fireEvent,render,screen} from '@testing-library/react';import {it,expect,vi} from 'vitest';import {WorkspaceSelector} from './WorkspaceSelector';
const mocks=vi.hoisted(()=>({workspace:vi.fn(),openLink:vi.fn(),endpoint:'http://127.0.0.1:8787'}));
vi.mock('./workspace',()=>({activeWorkspace:()=>({connection:{workspaceId:'test',workspaceName:'Test',endpoint:mocks.endpoint},client:{workspace:mocks.workspace}})}));vi.mock('@tauri-apps/api/core',()=>({invoke:vi.fn(async()=>[])}));vi.mock('../links',()=>({openLink:mocks.openLink}));vi.mock('./RemoteDesktop',()=>({RemoteDesktop:()=> <div>Remote desktop surface</div>}));vi.mock('./LocalProjectImport',()=>({LocalProjectImport:()=>null}));vi.mock('../components/UnifiedWorkspace',()=>({UnifiedWorkspace:()=> <div className="unified-workspace">Machine dashboard</div>}));
it('offers a visible desktop control',async()=>{mocks.workspace.mockResolvedValue({result:null});render(<WorkspaceSelector/>);await act(async()=>{});fireEvent.click(screen.getByRole('button',{name:'Open remote desktop'}));expect(screen.getByText('Remote desktop surface')).toBeInTheDocument();});
it('retains pending browser requests without polling header metrics',async()=>{
 vi.useFakeTimers();let requests=0;mocks.workspace.mockImplementation(async(_id:string,_route:string,args:{command:string})=>{if(args.command==='workspace_metrics')throw Error('unavailable');requests++;return {result:`https://github.com/login/device?request=${requests}`};});
 try{render(<WorkspaceSelector/>);await act(async()=>{});expect(requests).toBe(1);expect(screen.queryByLabelText('Workspace resource usage')).toBeNull();expect(mocks.workspace.mock.calls.every(call=>call[2].command!=='workspace_metrics')).toBe(true);await act(async()=>{await vi.advanceTimersByTimeAsync(3000);});expect(requests).toBe(1);fireEvent.click(screen.getByRole('button',{name:'Open browser ↗'}));expect(mocks.openLink).toHaveBeenCalledWith('https://github.com/login/device?request=1',true);await act(async()=>{await vi.advanceTimersByTimeAsync(3000);});expect(requests).toBe(2);
 }finally{vi.useRealTimers();}
});
it('separates new workspace setup and scopes controls to the selected workspace tab',async()=>{
 mocks.workspace.mockResolvedValue({result:null});render(<WorkspaceSelector/>);await act(async()=>{});
 fireEvent.click(screen.getByTitle('Test · Connecting…'));
 expect(screen.getByRole('menu',{name:'Switch workspace'})).toBeInTheDocument();
 fireEvent.click(screen.getByRole('menuitem',{name:/Manage workspaces/}));
 expect(screen.queryByRole('menu')).toBeNull();
 expect(screen.getByRole('tab',{name:/Test/})).toHaveAttribute('aria-selected','true');
 expect(screen.getByText('Personal accounts')).toBeInTheDocument();
 expect(screen.queryByText('Add remote workspace')).toBeNull();
 fireEvent.click(screen.getByRole('tab',{name:'Local workspace'}));
 expect(screen.queryByRole('button',{name:'Copy accounts'})).toBeNull();
 expect(screen.getByRole('button',{name:'Use this workspace'})).toBeInTheDocument();
 fireEvent.click(screen.getByRole('button',{name:'+ Add a workspace'}));
 expect(screen.getByRole('dialog',{name:'Add a workspace'})).toBeInTheDocument();
 // Canopy cloud is hidden: adding a workspace means connecting your own machine.
 expect(screen.queryByRole('radio',{name:'Canopy cloud'})).toBeNull();expect(screen.queryByText(/T3/)).toBeNull();
 expect(screen.getByText('npx -y canopy-host@latest up')).toBeInTheDocument();expect(screen.getByLabelText('Paste the link it prints')).toBeInTheDocument();
 expect(screen.queryByRole('tablist',{name:'Workspaces'})).toBeNull();
});
it('selects All workspaces like any workspace: no dialog, header says so, check mark',async()=>{
 localStorage.clear();resetAllWorkspacesForTest();
 mocks.workspace.mockResolvedValue({result:null});render(<WorkspaceSelector/>);await act(async()=>{});
 fireEvent.click(screen.getByTitle('Test · Connecting…'));
 fireEvent.click(screen.getByRole('menuitemradio',{name:/^All workspaces/}));
 expect(screen.queryByRole('dialog',{name:'All workspaces'})).toBeNull();
 expect(isAllWorkspaces()).toBe(true);
 expect(screen.getByText('All workspaces',{selector:'.workspace-name'})).toBeInTheDocument();
 fireEvent.click(screen.getByRole('button',{name:/All workspaces/}));
 expect(screen.getByRole('menuitemradio',{name:/^All workspaces/})).toHaveAttribute('aria-checked','true');
 setAllWorkspaces(false);
});
it('hides Hibernate on BYOM machines',async()=>{
 mocks.endpoint='http://127.0.0.1:8787';
 mocks.workspace.mockResolvedValue({result:null});
 render(<WorkspaceSelector onHibernateWorkspace={vi.fn()}/>);await act(async()=>{});
 expect(screen.queryByRole('button',{name:'Hibernate workspace'})).toBeNull();
});
it('offers workspace hibernation with a confirmation and runs the project snapshot workflow',async()=>{
 mocks.endpoint='https://test.workspaces.canopyide.dev';
 try{
  mocks.workspace.mockResolvedValue({result:null});const hibernate=vi.fn().mockResolvedValue(undefined);
  render(<WorkspaceSelector onHibernateWorkspace={hibernate}/>);await act(async()=>{});
  fireEvent.click(screen.getByRole('button',{name:'Hibernate workspace'}));
  expect(screen.getByText('Hibernate Test?')).toBeInTheDocument();
  expect(screen.getByText(/Save all open projects, then stop/)).toBeInTheDocument();
  expect(hibernate).not.toHaveBeenCalled();
  fireEvent.click(screen.getAllByRole('button',{name:/Hibernate workspace/}).at(-1)!);
  await act(async()=>{});expect(hibernate).toHaveBeenCalledOnce();
 }finally{mocks.endpoint='http://127.0.0.1:8787';}
});
it('replaces the confirmation with live nonmodal stages and can minimize while shutdown is pending',async()=>{
 mocks.endpoint='https://test.workspaces.canopyide.dev';
 try{
  let publish!:(value:any)=>void;let finish!:()=>void;const hibernate=vi.fn((listener?:Function)=>{publish=listener as any;return new Promise<void>(resolve=>{finish=resolve;});});mocks.workspace.mockResolvedValue({result:null});render(<WorkspaceSelector onHibernateWorkspace={hibernate}/>);await act(async()=>{});fireEvent.click(screen.getByRole('button',{name:'Hibernate workspace'}));fireEvent.click(screen.getAllByRole('button',{name:/Hibernate workspace/}).at(-1)!);expect(screen.queryByText('Hibernate Test?')).toBeNull();expect(screen.getByLabelText('Workspace hibernation progress')).toBeInTheDocument();await act(async()=>publish({phase:'stopping-compute',shutdownAccepted:true}));fireEvent.click(screen.getByRole('button',{name:'Continue working'}));expect(screen.getByRole('status')).toHaveTextContent('Stop compute');expect(screen.queryByRole('button',{name:'Cancel'})).toBeNull();expect(hibernate).toHaveBeenCalledOnce();await act(async()=>finish());expect(screen.getByRole('status')).toHaveTextContent('Compute is stopped');
 }finally{mocks.endpoint='http://127.0.0.1:8787';}
});
it('switches from the header dropdown in one click without opening the manage panel',async()=>{
 mocks.workspace.mockResolvedValue({result:null});const mode=await import('../executionMode');const spy=vi.spyOn(mode,'setExecutionMode').mockResolvedValue(undefined as never);vi.spyOn(mode,'canSwitchExecutionMode').mockReturnValue(true);
 render(<WorkspaceSelector/>);await act(async()=>{});
 fireEvent.click(screen.getByTitle('Test · Connecting…'));
 const rows=screen.getAllByRole('menuitemradio');expect(rows.map(row=>row.textContent)).toEqual(expect.arrayContaining([expect.stringContaining('Local workspace'),expect.stringContaining('Test')]));
 expect(screen.getByRole('menuitemradio',{name:/Test/})).toHaveAttribute('aria-checked','true');
 await act(async()=>{fireEvent.click(screen.getByRole('menuitemradio',{name:/Local workspace/}));});
 expect(spy).toHaveBeenCalledWith('local');
 expect(screen.queryByRole('dialog',{name:'Workspaces'})).toBeNull();
});
