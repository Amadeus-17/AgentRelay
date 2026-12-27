import type { ThreadSummaryModel as Row, ChatModel } from '../types'
import { sameConversation } from '../../conversation-ref'

export const names = {codex:'Codex',claude:'Claude',antigravity:'Antigravity'}
export const label=(row:Row)=>[row.project,row.title].filter(Boolean).join(' · ')
export function blockReason(row:Row,chat:ChatModel|undefined,ready:boolean){
  const sameTarget=Boolean(chat && sameConversation(row.ref,chat.thread.ref))
  const canOfflineQueue=Boolean(sameTarget && chat?.canDefer && !chat.claude)
  if(!ready && !canOfflineQueue)return '等电脑网关连接后再发'
  if(!chat || !sameTarget)return '请先打开并核对目标会话'
  if(chat.loading || (!chat.ready && !canOfflineQueue))return chat.error||'正在同步原会话…'
  if(chat.draft || chat.draftImages?.length)return '原会话已有草稿，请先处理，管家不会覆盖'
  if(chat.working||chat.uncertain||chat.outbox?.length||chat.pendingQueue)return '有消息尚未确认，请先查看原会话'
  if(chat.requests.length||chat.asyncQuestions?.length||chat.claude?.requests.length||chat.thread.state==='waiting')return '原会话有待处理的问题或审批'
  if(row.agent==='claude'){
    if(!chat.claude||chat.claude.routeChoices&&!chat.claude.route)return '请先选定 Claude 的发送方式'
    if(chat.claude.route==='desktop'&&!chat.claude.desktopAvailable)return '请先在电脑打开这条 Claude 对话'
    if(chat.claude.requiresHandoff&&!chat.claude.handoffConfirmed)return '请先在原会话确认交接'
  }
  if(chat.running&&!chat.capabilities.steer&&!canOfflineQueue)return '当前步骤不支持追加，请稍后再发'
  if(!chat.running&&!chat.capabilities.send&&!canOfflineQueue)return chat.error||'原会话暂时无法发送'
  return ''
}
