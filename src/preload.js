'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('shisui', {
  listFeeds: () => ipcRenderer.invoke('feeds:list'),
  addFeed: (payload) => ipcRenderer.invoke('feeds:add', payload),      // { url, description, authorEmail }
  batchAddFeeds: (urls) => ipcRenderer.invoke('feeds:batchAdd', urls), // string[]
  updateFeed: (payload) => ipcRenderer.invoke('feeds:update', payload),// { id, url, title, description, authorEmail }
  removeFeed: (id) => ipcRenderer.invoke('feeds:remove', id),
  refreshFeed: (feedId) => ipcRenderer.invoke('feeds:refresh', feedId),

  getMailConfig: () => ipcRenderer.invoke('mail:getConfig'),
  setMailConfig: (payload) => ipcRenderer.invoke('mail:setConfig', payload), // { email, authCode }
  sendMail: (payload) => ipcRenderer.invoke('mail:send', payload),           // { to, subject, body }

  listArticles: (query) => ipcRenderer.invoke('articles:list', query),
  getArticle: (id) => ipcRenderer.invoke('articles:get', id),
  markRead: (id, read) => ipcRenderer.invoke('articles:markRead', { id, read }),
  markAllRead: (feedId) => ipcRenderer.invoke('articles:markAllRead', feedId),
  toggleStar: (id) => ipcRenderer.invoke('articles:toggleStar', id),
  fetchFull: (id) => ipcRenderer.invoke('articles:fetchFull', id),

  exportOPML: () => ipcRenderer.invoke('app:exportOPML'),
  importOPML: (xml) => ipcRenderer.invoke('app:importOPML', xml),
  importOPMLFile: () => ipcRenderer.invoke('app:importOPMLFile'),

  on: (channel, cb) => {
    const allowed = ['feeds:changed', 'articles:updated', 'refresh:status'];
    if (!allowed.includes(channel)) return;
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
