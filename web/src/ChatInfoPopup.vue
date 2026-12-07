<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { initials, avatarUrl, setAvatarCache } from './helpers.js'
import Window from './Window.vue'

const props = defineProps({
  selectedBot: { type: String, default: '' },
  chat: { type: Object, default: null },
  participants: { type: Array, default: () => [] },
  contacts: { type: Array, default: () => [] }
})
const emit = defineEmits(['close', 'leave-group', 'refresh-participants', 'chat-changed'])

// -------- Group info / actions --------

const isGroup = ref(false)
const subject = ref('')
const description = ref('')
const infoLoading = ref(false)
const addPhone = ref('')
const adding = ref(false)
const actionError = ref('')
const avatarFailed = ref(false)
// Local cache-buster for a photo this user just uploaded: the chat event with the
// new avatarVersion may arrive a moment later, and the browser would otherwise
// serve the previous photo from its own cache.
const avatarStamp = ref(0)
const photoSaving = ref(false)
const photoInputRef = ref(null)

// -------- Edit group name / description --------
const editingName = ref(false)
const editingDesc = ref(false)
const savingEdit = ref(false)
const nameDraft = ref('')
const descDraft = ref('')

function avatarSrc() {
  if (avatarFailed.value || !props.chat?.jid) return ''
  const version = Math.max(Number(props.chat.avatarVersion || 0), avatarStamp.value)
  return avatarUrl({ ...props.chat, avatarVersion: version }, props.selectedBot, true)
}

// -------- Change the group photo --------

function pickGroupPhoto() {
  if (photoSaving.value || !isGroup.value || !props.chat?.jid) return
  photoInputRef.value?.click()
}

async function onGroupPhotoPicked(event) {
  const file = event.target?.files?.[0]
  // Reset the input so picking the same file twice fires `change` again.
  if (event.target) event.target.value = ''
  if (!file || !props.chat?.jid) return
  if (!/^image\//i.test(file.type)) {
    actionError.value = 'אפשר להעלות רק תמונה'
    return
  }
  if (file.size > 16 * 1024 * 1024) {
    actionError.value = 'התמונה גדולה מדי (מקסימום 16MB)'
    return
  }
  photoSaving.value = true
  actionError.value = ''
  try {
    const body = new FormData()
    body.append('bot', props.selectedBot)
    body.append('jid', props.chat.jid)
    body.append('file', file, file.name || 'group-photo.jpg')
    await api('/api/group-photo', { method: 'POST', body })
    avatarFailed.value = false
    avatarStamp.value = Date.now()
    // The group may have had no photo before, which caches it as "no avatar".
    setAvatarCache(props.chat.jid, true)
    emit('chat-changed')
  } catch (err) {
    actionError.value = err.message
  } finally {
    photoSaving.value = false
  }
}

// Open the full-resolution avatar in a new browser tab (matching the
// right-click "open image in new tab" behavior).
function openOriginalAvatar() {
  const url = avatarSrc()
  if (!url) return
  window.open(url, '_blank', 'noopener')
}
function onAvatarError() {
  avatarFailed.value = true
}

function api(path, options = {}) {
  return fetch(path, {
    ...options,
    headers: options.headers || {}
  }).then(async response => {
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
      const error = new Error(data.error || 'שגיאה')
      error.status = response.status
      throw error
    }
    return data
  })
}

async function loadGroupInfo() {
  if (!isGroup.value || !props.chat?.jid) return
  infoLoading.value = true
  try {
    const params = new URLSearchParams({ bot: props.selectedBot, jid: props.chat.jid })
    const data = await api(`/api/group-participants?${params}`)
    subject.value = data.info?.subject ?? props.chat.name ?? ''
    description.value = data.info?.description || ''
  } catch {}
  finally {
    infoLoading.value = false
  }
}

function startEditName() {
  if (savingEdit.value) return
  nameDraft.value = subject.value || props.chat?.name || ''
  editingName.value = true
}
function startEditDesc() {
  if (savingEdit.value) return
  descDraft.value = description.value || ''
  editingDesc.value = true
}
function cancelEditName() {
  editingName.value = false
}
function cancelEditDesc() {
  editingDesc.value = false
}
async function saveGroupUpdate() {
  if (savingEdit.value || !props.chat?.jid) return
  // Trim; allow empty description but require a non-empty name.
  const nextName = nameDraft.value.trim()
  const nextDesc = descDraft.value
  if (editingName.value && !nextName) return
  savingEdit.value = true
  actionError.value = ''
  const prevSubject = subject.value
  const prevDescription = description.value
  try {
    await api('/api/group-update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bot: props.selectedBot,
        jid: props.chat.jid,
        subject: editingName.value ? nextName : undefined,
        description: editingDesc.value ? nextDesc : undefined
      })
    })
    if (editingName.value) {
      subject.value = nextName
      editingName.value = false
    }
    if (editingDesc.value) {
      description.value = nextDesc
      editingDesc.value = false
    }
    emit('chat-changed')
  } catch (err) {
    actionError.value = err.message
    subject.value = prevSubject
    description.value = prevDescription
  } finally {
    savingEdit.value = false
  }
}

async function addUser() {
  if (adding.value || !props.chat?.jid || !addPhone.value.trim()) return
  adding.value = true
  actionError.value = ''
  try {
    await api('/api/group-add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bot: props.selectedBot, jid: props.chat.jid, phone: addPhone.value.trim() })
    })
    addPhone.value = ''
    showAddModal.value = false
    emit('refresh-participants')
  } catch (err) {
    actionError.value = err.message
  } finally {
    adding.value = false
  }
}

// -------- Add member (phone / contacts) --------

const showAddModal = ref(false)
const addTab = ref('phone') // 'phone' | 'contacts'
const contactSearch = ref('')
const addingContact = ref('')

function searchable(value) {
  return String(value ?? '').toLowerCase().replace(/@.*$/, '')
}

function openAddModal() {
  addPhone.value = ''
  contactSearch.value = ''
  addTab.value = 'phone'
  actionError.value = ''
  showAddModal.value = true
}

function closeAddModal() {
  showAddModal.value = false
  addPhone.value = ''
  contactSearch.value = ''
  actionError.value = ''
  adding.value = false
  addingContact.value = ''
}

function switchAddTab(tab) {
  addTab.value = tab
  actionError.value = ''
  if (tab === 'contacts' && !contactSearch.value) contactSearch.value = ''
}
function memberIdentities() {
  return new Set(props.participants.flatMap(p => {
    const keys = []
    for (const value of [p?.jid, p?.phoneNumber]) {
      if (value) keys.push(searchable(String(value).replace(/@.*$/, '')))
    }
    return keys
  }))
}

const availableContacts = computed(() => {
  const term = searchable(contactSearch.value).trim()
  const members = memberIdentities()
  const list = (props.contacts || []).filter(c => {
    if (!c?.phoneNumber) return false
    const id = searchable(c.phoneNumber)
    const jid = searchable(c.jid || '')
    if (members.has(id) || members.has(jid)) return false
    if (!term) return true
    return searchable(c.name).includes(term) || id.includes(term) || jid.includes(term)
  })
  return list.slice(0, 100)
})

async function addContact(contact) {
  const phone = contact?.phoneNumber
  if (addingContact.value || !phone) return
  addingContact.value = contact.jid || contact.phoneNumber
  actionError.value = ''
  try {
    await api('/api/group-add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bot: props.selectedBot, jid: props.chat.jid, phone })
    })
    showAddModal.value = false
    contactSearch.value = ''
    emit('refresh-participants')
  } catch (err) {
    actionError.value = err.message
  } finally {
    addingContact.value = ''
  }
}

// -------- Add user to a group the bot manages (user chats only) --------

const showGroupsModal = ref(false)
const managedGroupList = ref([])
const groupsLoading = ref(false)
const addingGroup = ref('')

function closeGroupsModal() {
  showGroupsModal.value = false
  addingGroup.value = ''
  actionError.value = ''
}

async function openGroupsModal() {
  if (groupsLoading.value) return
  showGroupsModal.value = true
  actionError.value = ''
  managedGroupList.value = []
  groupsLoading.value = true
  try {
    const params = new URLSearchParams({ bot: props.selectedBot })
    const data = await api(`/api/managed-groups?${params}`)
    managedGroupList.value = data.groups || []
  } catch (err) {
    actionError.value = err.message
  } finally {
    groupsLoading.value = false
  }
}

async function addToGroup(group) {
  if (addingGroup.value || !group?.jid) return
  if (!props.chat?.phoneNumber) {
    actionError.value = 'אין מספר טלפון למשתמש'
    return
  }
  addingGroup.value = group.jid
  actionError.value = ''
  try {
    await api('/api/group-add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bot: props.selectedBot, jid: group.jid, phone: props.chat.phoneNumber })
    })
    showGroupsModal.value = false
  } catch (err) {
    actionError.value = err.message
  } finally {
    addingGroup.value = ''
  }
}

// -------- Share API links (groups and private chats) --------
const shareLinks = ref([])
const shareLoading = ref(false)
const shareCreating = ref(false)
const shareError = ref('')
const copiedToken = ref('')
const copiedAttachments = ref('')
const copiedAll = ref('')

function shareUrl(link) {
  return `${window.location.origin}/api/share/${encodeURIComponent(link.token)}`
}

// JSON index of every attachment in the chat, with a download URL per message.
function attachmentsUrl(link) {
  return `${shareUrl(link)}/attachments`
}

// Same payload, but the whole stored history instead of the latest 300 messages.
function allHistoryUrl(link) {
  return `${shareUrl(link)}?limit=all`
}


async function loadShareLinks() {
  if (!props.chat?.jid) return
  shareLoading.value = true
  shareError.value = ''
  try {
    const params = new URLSearchParams({ bot: props.selectedBot, jid: props.chat.jid })
    const data = await api(`/api/shares?${params}`)
    shareLinks.value = data.links || []
  } catch (err) {
    shareError.value = err.message
  } finally {
    shareLoading.value = false
  }
}

async function createShareLink() {
  if (shareCreating.value || !props.chat?.jid) return
  shareCreating.value = true
  shareError.value = ''
  try {
    const data = await api('/api/shares', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bot: props.selectedBot, jid: props.chat.jid })
    })
    if (data.link) shareLinks.value = [data.link, ...shareLinks.value]
  } catch (err) {
    shareError.value = err.message
  } finally {
    shareCreating.value = false
  }
}

async function revokeShareLink(link) {
  if (!confirm('לבטל את קישור ה-API?')) return
  shareError.value = ''
  try {
    await api(`/api/shares/${encodeURIComponent(link.token)}`, { method: 'DELETE' })
    shareLinks.value = shareLinks.value.filter(item => item.token !== link.token)
  } catch (err) {
    shareError.value = err.message
  }
}

async function copyShareUrl(link) {
  const url = shareUrl(link)
  try {
    await navigator.clipboard.writeText(url)
    copiedToken.value = link.token
    setTimeout(() => {
      if (copiedToken.value === link.token) copiedToken.value = ''
    }, 1500)
  } catch {
    // Clipboard may be unavailable (http origins): fall back to a prompt.
    window.prompt('העתק את הקישור', url)
  }
}

async function copyAttachmentsUrl(link) {
  const url = attachmentsUrl(link)
  try {
    await navigator.clipboard.writeText(url)
    copiedAttachments.value = link.token
    setTimeout(() => {
      if (copiedAttachments.value === link.token) copiedAttachments.value = ''
    }, 1500)
  } catch {
    window.prompt('העתק את הקישור', url)
  }
}

async function copyAllHistoryUrl(link) {
  const url = allHistoryUrl(link)
  try {
    await navigator.clipboard.writeText(url)
    copiedAll.value = link.token
    setTimeout(() => {
      if (copiedAll.value === link.token) copiedAll.value = ''
    }, 1500)
  } catch {
    window.prompt('העתק את הקישור', url)
  }
}

function onLeaveGroup() {
  if (!confirm('לעזוב את הקבוצה?')) return
  emit('leave-group')
}

// -------- Group invite (join) link --------
// Available only when the bot is a group admin; any error is treated as
// "link not available" and the section stays hidden.
const inviteLink = ref('')
const inviteLoading = ref(false)
const copiedInvite = ref('')

async function loadInviteLink() {
  if (!isGroup.value || !props.chat?.jid) return
  inviteLoading.value = true
  try {
    const params = new URLSearchParams({ bot: props.selectedBot, jid: props.chat.jid })
    const data = await api(`/api/group-invite?${params}`)
    inviteLink.value = data.link || ''
  } catch {
    inviteLink.value = ''
  } finally {
    inviteLoading.value = false
  }
}

async function copyInviteUrl() {
  if (!inviteLink.value) return
  try {
    await navigator.clipboard.writeText(inviteLink.value)
    copiedInvite.value = inviteLink.value
    setTimeout(() => {
      if (copiedInvite.value === inviteLink.value) copiedInvite.value = ''
    }, 1500)
  } catch {
    // Clipboard may be unavailable (http origins): fall back to a prompt.
    window.prompt('העתק את קישור ההצטרפות', inviteLink.value)
  }
}

function openInviteLink() {
  if (inviteLink.value) window.open(inviteLink.value, '_blank', 'noopener')
}

watch(() => props.chat, (chat) => {
  isGroup.value = Boolean(chat?.isGroup)
  subject.value = chat?.name || ''
  description.value = ''
  addPhone.value = ''
  actionError.value = ''
  avatarFailed.value = false
  avatarStamp.value = 0
  showAddModal.value = false
  showGroupsModal.value = false
  managedGroupList.value = []
  groupsLoading.value = false
  addingGroup.value = ''
  contactSearch.value = ''
  editingName.value = false
  editingDesc.value = false
  shareLinks.value = []
  shareError.value = ''
  copiedToken.value = ''
  copiedAttachments.value = ''
  copiedAll.value = ''
  inviteLink.value = ''
  copiedInvite.value = ''
  if (props.chat?.jid) loadShareLinks()
  if (isGroup.value) {
    loadGroupInfo()
    loadInviteLink()
  }
}, { immediate: true })
</script>

<template>
  <Window
    class="chat-info-popup"
    storage-key="wa-ui-chatinfo-window"
    title="פרטי שיחה"
    :default-w="380"
    :default-h="460"
    @close="emit('close')"
  >
    <section class="chat-info-body">
      <div class="chat-info-hero">
        <div class="chat-info-hero-avatar">
          <img
            v-if="avatarSrc()"
            :src="avatarSrc()"
            alt=""
            class="chat-info-avatar image"
            draggable="false"
            title="הצג בגודל מלא"
            @click="openOriginalAvatar"
            @error="onAvatarError"
          />
          <span
            v-else
            class="chat-info-avatar"
            title="הצג בגודל מלא"
            @click="openOriginalAvatar()"
          >{{ chat?.name ? initials(chat) : (chat?.jid || '?').slice(0, 2) }}</span>
          <button
            v-if="isGroup"
            type="button"
            class="chat-info-photo-edit"
            :disabled="photoSaving"
            :title="photoSaving ? 'מעלה תמונה…' : 'החלף תמונת קבוצה'"
            @click.stop="pickGroupPhoto"
          >{{ photoSaving ? '⏳' : '📷' }}</button>
          <input ref="photoInputRef" class="hidden-file-input" type="file" accept="image/*" @change="onGroupPhotoPicked" />
        </div>
        <div class="chat-info-identity">
          <div class="chat-info-name-row">
            <template v-if="editingName">
              <input
                v-model="nameDraft"
                class="chat-info-edit-input"
                :disabled="savingEdit"
                @keydown.enter="saveGroupUpdate"
                @keydown.esc="cancelEditName"
              />
              <button type="button" class="chat-info-edit-btn" :disabled="savingEdit || !nameDraft.trim()" @click="saveGroupUpdate" title="שמור">✓</button>
              <button type="button" class="chat-info-edit-btn" :disabled="savingEdit" @click="cancelEditName" title="ביטול">×</button>
            </template>
            <template v-else>
              <strong class="chat-info-name" dir="auto">{{ subject || chat?.name || chat?.jid || '' }}</strong>
              <button v-if="isGroup" type="button" class="chat-info-edit-pencil" title="עריכת שם" @click="startEditName">✏️</button>
            </template>
          </div>
          <span v-if="chat?.phoneNumber" class="chat-info-phone" dir="ltr">{{ chat.phoneNumber }}</span>
          <span v-else-if="isGroup" class="chat-info-phone">קבוצה</span>
          <span v-if="isGroup" class="chat-info-group-id" title="מזהה קבוצה (jid)" dir="ltr">{{ chat.jid }}</span>
        </div>
      </div>

      <!-- Group description -->
      <div v-if="isGroup" class="chat-info-desc">
        <div class="chat-info-desc-head">
          <span class="chat-info-desc-label">תיאור</span>
          <button v-if="!editingDesc" type="button" class="chat-info-edit-pencil" title="עריכת תיאור" @click="startEditDesc">✏️</button>
        </div>
        <textarea
          v-if="editingDesc"
          v-model="descDraft"
          class="chat-info-desc-input"
          rows="3"
          :disabled="savingEdit"
          @keydown.esc="cancelEditDesc"
        ></textarea>
        <div v-else-if="infoLoading" class="chat-info-empty">טוען…</div>
        <p v-else-if="description" class="chat-info-desc-text" dir="auto">{{ description }}</p>
        <p v-else class="chat-info-empty">אין תיאור קבוצה</p>
        <div v-if="editingDesc" class="chat-info-desc-actions">
          <button type="button" class="chat-info-action-btn" :disabled="savingEdit" @click="saveGroupUpdate">{{ savingEdit ? 'שומר…' : '✓ שמור' }}</button>
          <button type="button" class="chat-info-cancel-btn" :disabled="savingEdit" @click="cancelEditDesc">ביטול</button>
        </div>
      </div>

      <!-- Group invite (join) link, when the bot can read it -->
      <div v-if="isGroup && inviteLink" class="chat-info-invite">
        <div class="chat-info-share-head">
          <span class="chat-info-desc-label">קישור הצטרפות לקבוצה</span>
          <button
            type="button"
            class="chat-info-edit-pencil"
            title="פתח את הקישור בטאב חדש"
            @click="openInviteLink"
          >↗</button>
        </div>
        <div class="chat-info-share-link">
          <input class="chat-info-share-url" dir="ltr" readonly :value="inviteLink" @focus="$event.target.select()" />
          <button type="button" class="chat-info-share-copy" @click="copyInviteUrl">
            {{ copiedInvite ? '✓ הועתק' : 'העתק' }}
          </button>
        </div>
      </div>

      <!-- Add member trigger -->
      <div v-if="isGroup" class="chat-info-add-trigger">
        <button type="button" class="chat-info-action-btn chat-info-add-member-btn" @click="openAddModal">
          ➕ הוסף משתמש
        </button>
      </div>
      <!-- Add this user to a group the bot manages -->
      <div v-else-if="chat?.phoneNumber" class="chat-info-add-trigger">
        <button type="button" class="chat-info-action-btn chat-info-add-member-btn" @click="openGroupsModal">
          ➕ הוסף לקבוצה
        </button>
      </div>
      <p v-if="actionError" class="chat-info-error">{{ actionError }}</p>

      <!-- Share API link (read-only, no login) -->
      <div v-if="chat?.jid" class="chat-info-share">
        <div class="chat-info-share-head">
          <span class="chat-info-desc-label">קישור API (קריאה ללא התחברות)</span>
          <button
            type="button"
            class="chat-info-action-btn chat-info-share-create"
            :disabled="shareCreating"
            @click="createShareLink"
          >{{ shareCreating ? 'יוצר…' : '➕ צור קישור' }}</button>
        </div>
        <p class="chat-info-share-hint">
          קישור ציבורי לקריאת 300 ההודעות האחרונות {{ isGroup ? 'בקבוצה' : 'בשיחה' }} (JSON), לשימוש כלי AI.
          להורדת <strong>כל ההיסטוריה</strong> הוסיפו <code>?limit=all</code> לכתובת.
        </p>
        <p v-if="shareError" class="chat-info-error">{{ shareError }}</p>
        <p v-else-if="shareLoading" class="chat-info-empty">טוען…</p>
        <p v-else-if="!shareLinks.length" class="chat-info-empty">אין קישורים פעילים</p>
        <div v-for="link in shareLinks" :key="link.token" class="chat-info-share-item">
          <div class="chat-info-share-link">
            <input class="chat-info-share-url" dir="ltr" readonly :value="shareUrl(link)" @focus="$event.target.select()" />
            <button type="button" class="chat-info-share-copy" @click="copyShareUrl(link)">
              {{ copiedToken === link.token ? '✓ הועתק' : 'העתק' }}
            </button>
            <button type="button" class="chat-info-share-revoke" title="בטל קישור" @click="revokeShareLink(link)">🗑️</button>
          </div>
          <div class="chat-info-share-link">
            <input class="chat-info-share-url" dir="ltr" readonly :value="attachmentsUrl(link)" @focus="$event.target.select()" />
            <button type="button" class="chat-info-share-copy" @click="copyAttachmentsUrl(link)">
              {{ copiedAttachments === link.token ? '✓ הועתק' : 'העתק קבצים' }}
            </button>
          </div>
          <div class="chat-info-share-link">
            <input class="chat-info-share-url" dir="ltr" readonly :value="allHistoryUrl(link)" @focus="$event.target.select()" />
            <button type="button" class="chat-info-share-copy" @click="copyAllHistoryUrl(link)">
              {{ copiedAll === link.token ? '✓ הועתק' : 'כל ההיסטוריה' }}
            </button>
          </div>
          <p class="chat-info-share-hint chat-info-share-media-hint" dir="ltr">
            {{ shareUrl(link) }}/media?id=&lt;message-id&gt;
          </p>
        </div>
      </div>

      <template v-if="isGroup">
        <div class="chat-info-section-title">
          משתמשים <span class="chat-info-count">{{ participants.length }}</span>
        </div>
        <div class="chat-info-participants">
          <p v-if="!participants.length" class="chat-info-empty">אין משתמשים</p>
          <div
            v-for="participant in participants"
            :key="participant.jid || participant.phoneNumber"
            class="chat-info-participant"
          >
            <span class="chat-info-participant-avatar">{{ initials(participant) }}</span>
            <div class="chat-info-participant-copy">
              <strong dir="auto">
                {{ participant.name || participant.phoneNumber || participant.jid }}
                <em v-if="participant.admin" class="chat-info-admin" title="מנהל/בעלים">👑</em>
              </strong>
              <small v-if="participant.phoneNumber" dir="ltr">{{ participant.phoneNumber }}</small>
            </div>
          </div>
        </div>
      </template>
    </section>

    <footer v-if="isGroup" class="chat-info-footer">
      <button type="button" class="chat-info-leave" @click="onLeaveGroup">
        🙋 עזוב את הקבוצה
      </button>
    </footer>

    <!-- Add-member modal (overlay) -->
    <div v-if="showAddModal" class="chat-info-modal-backdrop" @mousedown.self="closeAddModal">
      <div class="chat-info-modal" @mousedown.stop>
        <header class="chat-info-modal-head">
          <strong>הוסף משתמש</strong>
          <button type="button" class="chat-info-modal-close" @click="closeAddModal" title="סגור" aria-label="סגור"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12 19 6.41Z" fill="currentColor"/></svg></button>
        </header>

        <div class="chat-info-modal-tabs" role="tablist">
          <button type="button" :class="{ active: addTab === 'phone' }" @click="switchAddTab('phone')">📱 לפי טלפון</button>
          <button type="button" :class="{ active: addTab === 'contacts' }" @click="switchAddTab('contacts')">👥 מאנשי קשר</button>
        </div>

        <div class="chat-info-modal-body">
          <!-- Phone tab -->
          <div v-if="addTab === 'phone'" class="chat-info-phone-tab">
            <input
              v-model="addPhone"
              type="tel"
              placeholder="הזן מספר טלפון"
              class="chat-info-add-input"
              autofocus
              @keydown.enter="addUser"
            />
            <button type="button" class="chat-info-action-btn" :disabled="adding || !addPhone.trim()" @click="addUser">
              {{ adding ? 'מוסיף…' : '➕ הוסף' }}
            </button>
          </div>

          <!-- Contacts tab -->
          <div v-else class="chat-info-contacts-tab">
            <input
              v-model="contactSearch"
              type="search"
              placeholder="חיפוש איש קשר"
              class="chat-info-add-input"
              autofocus
            />
            <div class="chat-info-contacts-list">
              <p v-if="!availableContacts.length" class="chat-info-empty">אין אנשי קשר זמינים</p>
              <button
                v-for="contact in availableContacts"
                :key="contact.jid || contact.phoneNumber"
                type="button"
                class="chat-info-contact"
                @click="addContact(contact)"
              >
                <span class="chat-info-participant-avatar">{{ initials(contact) }}</span>
                <div class="chat-info-participant-copy">
                  <strong dir="auto">{{ contact.name }}</strong>
                  <small v-if="contact.phoneNumber" dir="ltr">{{ contact.phoneNumber }}</small>
                </div>
                <span class="chat-info-contact-add">{{ addingContact === (contact.jid || contact.phoneNumber) ? 'מוסיף…' : '+' }}</span>
              </button>
            </div>
          </div>
        </div>

        <p v-if="actionError" class="chat-info-error chat-info-modal-error">{{ actionError }}</p>
      </div>
    </div>

    <!-- Add-to-group modal: pick one of the groups the bot manages -->
    <div v-if="showGroupsModal" class="chat-info-modal-backdrop" @mousedown.self="closeGroupsModal">
      <div class="chat-info-modal" @mousedown.stop>
        <header class="chat-info-modal-head">
          <strong>הוסף את {{ subject || chat?.name || chat?.jid }} לקבוצה</strong>
          <button type="button" class="chat-info-modal-close" @click="closeGroupsModal" title="סגור" aria-label="סגור"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12 19 6.41Z" fill="currentColor"/></svg></button>
        </header>
        <div class="chat-info-modal-body">
          <p v-if="groupsLoading" class="chat-info-empty">טוען…</p>
          <div v-else class="chat-info-contacts-list">
            <p v-if="!managedGroupList.length" class="chat-info-empty">אין קבוצות בניהולך</p>
            <button
              v-for="group in managedGroupList"
              :key="group.jid"
              type="button"
              class="chat-info-contact"
              @click="addToGroup(group)"
            >
              <span class="chat-info-participant-avatar">👥</span>
              <div class="chat-info-participant-copy">
                <strong dir="auto">{{ group.subject }}</strong>
              </div>
              <span class="chat-info-contact-add">{{ addingGroup === group.jid ? 'מוסיף…' : '+' }}</span>
            </button>
          </div>
        </div>
        <p v-if="actionError" class="chat-info-error chat-info-modal-error">{{ actionError }}</p>
      </div>
    </div>
  </Window>
</template>