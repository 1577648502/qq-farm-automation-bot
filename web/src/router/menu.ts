export interface MenuItem {
  path: string
  name: string
  label: string
  icon: string
  component: () => Promise<any>
  adminOnly?: boolean
  activityKey?: string
}
export const menuRoutes: MenuItem[] = [
  {
    path: '',
    name: 'dashboard',
    label: '概览',
    icon: 'i-carbon-chart-pie',
    component: () => import('@/views/Dashboard.vue'),
  },

  {
    path: 'personal',
    name: 'personal',
    label: '个人',
    icon: 'i-carbon-user',
    component: () => import('@/views/Personal.vue'),
  },

  {
    path: 'mall',
    name: 'mall',
    label: '道具商城',
    icon: 'i-carbon-shopping-cart',
    component: () => import('@/views/Mall.vue'),
  },

  {
    path: 'activity',
    name: 'activity',
    label: '荷风游记',
    icon: 'i-carbon-events',
    component: () => import('@/views/Activity.vue'),
    activityKey: 'heFengEnabled',
  },

  {
    path: 'qingniang',
    name: 'qingniang',
    label: '青酿换万金',
    icon: 'i-carbon-crop-growth',
    component: () => import('@/views/QingniangActivity.vue'),
    activityKey: 'qingNiangEnabled',
  },

  {
    path: 'star-activity',
    name: 'star-activity',
    label: '千星游记',
    icon: 'i-carbon-star',
    activityKey: 'qianXingEnabled',
    component: () => import('@/views/StarActivity.vue'),
  },

  {
    path: 'muge-activity',
    name: 'muge-activity',
    label: '牧歌初启',
    icon: 'i-carbon-music',
    activityKey: 'mugeEnabled',
    component: () => import('@/views/MugeActivity.vue'),
  },

  {
    path: 'weather-activity',
    name: 'weather-activity',
    label: '雨落成诗',
    icon: 'i-carbon-rain-drop',
    activityKey: 'yuLuoChengShiEnabled',
    component: () => import('@/views/WeatherActivity.vue'),
  },

  {
    path: 'charity-activity',
    name: 'charity-activity',
    label: '公益小红花',
    icon: 'i-carbon-favorite',
    activityKey: 'gongYiXiaoHongHuaEnabled',
    component: () => import('@/views/CharityActivity.vue'),
  },

  {
    path: 'mengchong-activity',
    name: 'mengchong-activity',
    label: '萌宠游记',
    icon: 'i-fas-paw',
    activityKey: 'mengChongEnabled',
    component: () => import('@/views/MengchongActivity.vue'),
  },

  {
    path: 'milk-tea-activity',
    name: 'milk-tea-activity',
    label: '奶茶热销中',
    icon: 'i-carbon-cafe',
    activityKey: 'milkTeaEnabled',
    component: () => import('@/views/MilkTeaActivity.vue'),
  },

  {
    path: 'maple-activity',
    name: 'maple-activity',
    label: '以薯换福',
    icon: 'i-carbon-sprout',
    activityKey: 'mapleEnabled',
    component: () => import('@/views/MapleActivity.vue'),
  },

  {
    path: 'collection',
    name: 'collection',
    label: '典藏室',
    icon: 'i-carbon-trophy',
    component: () => import('@/views/CollectionRoom.vue'),
  },

  {
    path: 'pet',
    name: 'pet',
    label: '\u5BA0\u7269',
    icon: 'i-fas-paw',
    component: () => import('@/views/Pet.vue'),
  },
  // 牧场入口已移到「个人 → 我的牧场」, 菜单不再单独列一项。
  // 路由本身保留(Personal.vue 里以 embedded 模式复用 Ranch.vue,
  // 直接访问 /ranch 仍可用, 方便排查)。
  {
    path: 'friends',
    name: 'friends',
    label: '好友',
    icon: 'i-carbon-user-multiple',
    component: () => import('@/views/Friends.vue'),
  },

  {
    path: 'analytics',
    name: 'analytics',
    label: '分析',
    icon: 'i-carbon-analytics',
    component: () => import('@/views/Analytics.vue'),
  },

  {
    path: 'protocol',
    name: 'protocol',
    label: '协议观察',
    icon: 'i-carbon-catalog',
    component: () => import('@/views/ProtocolObserver.vue'),
  },

  {
    path: 'settings',
    name: 'Settings',
    label: '设置',
    icon: 'i-carbon-settings',
    component: () => import('@/views/Settings.vue'),
  },

  {
    path: 'admin',
    name: 'admin',
    label: '后台',
    icon: 'i-carbon-settings-adjust',
    component: () => import('@/views/AdminPanel.vue'),
    adminOnly: true,
  },
]
