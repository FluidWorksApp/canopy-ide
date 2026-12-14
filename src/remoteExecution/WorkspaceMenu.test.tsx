import {render,screen,fireEvent,cleanup} from '@testing-library/react';
import {it,expect,vi,afterEach} from 'vitest';
import {WorkspaceMenu,type WorkspaceMenuRow} from './WorkspaceMenu';
afterEach(cleanup);
const anchor=()=>document.body.appendChild(document.createElement('button'));
it('shows why a shared workspace cannot be opened and does not switch to it',()=>{
 const reason='Sharing isn’t turned on for this workspace yet. Ask the owner to turn it on.';
 const rows:WorkspaceMenuRow[]=[{id:'local',name:'Local workspace',kind:'local',detail:'This Mac',tone:'quiet',active:true},{id:'managed:off',name:'Design',kind:'managed',detail:'Running',tone:'running',active:false,disabled:reason}];
 const pick=vi.fn();render(<WorkspaceMenu anchor={anchor()} rows={rows} busyId={null} error="" onPick={pick} allActive={false} onAllWorkspaces={vi.fn()} onManage={vi.fn()} onNew={vi.fn()} onClose={vi.fn()}/>);
 const row=screen.getByRole('menuitemradio',{name:/Design/});
 expect(row).toHaveAttribute('aria-disabled','true');expect(row).toHaveAttribute('title',reason);expect(row).toHaveTextContent(reason);
 fireEvent.click(row);expect(pick).not.toHaveBeenCalled();
});
it('offers all, new, and manage actions with keyboard navigation',()=>{
 const all=vi.fn(),close=vi.fn();
 const opener=anchor();
 render(<WorkspaceMenu anchor={opener} rows={[{id:'local',name:'Local workspace',kind:'local',detail:'This Mac',tone:'quiet',active:true}]} busyId={null} error="" onPick={vi.fn()} allActive={false} onAllWorkspaces={all} onManage={vi.fn()} onNew={vi.fn()} onClose={close}/>);
 const menu=screen.getByRole('menu',{name:'Switch workspace'});
 const actions=screen.getAllByRole('menuitem');
 expect(screen.getByRole('menuitemradio',{name:/^All workspaces/})).toHaveAttribute('aria-checked','false');
 expect(screen.getByRole('menuitem',{name:'New workspace…'})).toBeInTheDocument();
 expect(screen.getByRole('menuitem',{name:'Manage workspaces…'})).toBeInTheDocument();
 fireEvent.keyDown(menu,{key:'End'});expect(actions.at(-1)).toHaveFocus();
 fireEvent.keyDown(menu,{key:'Home'});expect(screen.getByRole('menuitemradio',{name:/^All workspaces/})).toHaveFocus();
 fireEvent.click(screen.getByRole('menuitemradio',{name:/^All workspaces/}));expect(all).toHaveBeenCalledOnce();
 fireEvent.keyDown(document,{key:'Escape'});expect(close).toHaveBeenCalledOnce();expect(opener).toHaveFocus();
});

it('All workspaces is a radio row that shows a check mark when on, like any workspace',()=>{
 render(<WorkspaceMenu anchor={anchor()} rows={[{id:'local',name:'Local workspace',kind:'local',detail:'This Mac',tone:'quiet',active:false}]} busyId={null} error="" onPick={vi.fn()} allActive={true} onAllWorkspaces={vi.fn()} onManage={vi.fn()} onNew={vi.fn()} onClose={vi.fn()}/>);
 const all=screen.getByRole('menuitemradio',{name:/^All workspaces/});
 expect(all).toHaveAttribute('aria-checked','true');expect(all).toHaveTextContent('✓');
 expect(screen.getByRole('menuitemradio',{name:/Local workspace/})).toHaveAttribute('aria-checked','false');
});

it('surfaces saved workspace store errors with a retry button',()=>{
 const retry=vi.fn();
 render(<WorkspaceMenu anchor={anchor()} rows={[{id:'local',name:'Local workspace',kind:'local',detail:'This Mac',tone:'quiet',active:true}]} busyId={null} error="" savedError="macOS Keychain did not respond in time." onRetrySaved={retry} onPick={vi.fn()} allActive={false} onAllWorkspaces={vi.fn()} onManage={vi.fn()} onNew={vi.fn()} onClose={vi.fn()}/>);
 expect(screen.getByRole('alert')).toHaveTextContent('macOS Keychain did not respond in time.');
 fireEvent.click(screen.getByRole('button',{name:'Retry'}));
 expect(retry).toHaveBeenCalledOnce();
});
