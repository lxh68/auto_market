import { createApp } from 'vue';
import {
  ElAlert, ElBadge, ElButton, ElCheckbox, ElCollapse, ElCollapseItem, ElDatePicker, ElDialog,
  ElDrawer, ElEmpty, ElIcon, ElInput, ElInputNumber, ElLoading, ElOption, ElProgress, ElSelect,
  ElSwitch, ElTable, ElTableColumn, ElTag, ElTimeline, ElTimelineItem,
} from 'element-plus';
import 'element-plus/es/components/base/style/css';
import 'element-plus/es/components/alert/style/css';
import 'element-plus/es/components/badge/style/css';
import 'element-plus/es/components/button/style/css';
import 'element-plus/es/components/checkbox/style/css';
import 'element-plus/es/components/collapse/style/css';
import 'element-plus/es/components/collapse-item/style/css';
import 'element-plus/es/components/date-picker/style/css';
import 'element-plus/es/components/dialog/style/css';
import 'element-plus/es/components/drawer/style/css';
import 'element-plus/es/components/empty/style/css';
import 'element-plus/es/components/icon/style/css';
import 'element-plus/es/components/input/style/css';
import 'element-plus/es/components/input-number/style/css';
import 'element-plus/es/components/loading/style/css';
import 'element-plus/es/components/message/style/css';
import 'element-plus/es/components/message-box/style/css';
import 'element-plus/es/components/option/style/css';
import 'element-plus/es/components/progress/style/css';
import 'element-plus/es/components/select/style/css';
import 'element-plus/es/components/switch/style/css';
// ElTable/ElTableColumn（2026-11-03 补注册）：SurveyView 是首个用表格的视图，
// 漏注册导致 <template #default="{ row }"> 对未知元素解构 undefined，整页渲染中断。
import 'element-plus/es/components/table/style/css';
import 'element-plus/es/components/tag/style/css';
import 'element-plus/es/components/timeline/style/css';
import 'element-plus/es/components/timeline-item/style/css';
import App from './App.vue';
import './styles.css';

const app = createApp(App);
for (const component of [
  ElAlert, ElBadge, ElButton, ElCheckbox, ElCollapse, ElCollapseItem, ElDatePicker, ElDialog,
  ElDrawer, ElEmpty, ElIcon, ElInput, ElInputNumber, ElOption, ElProgress, ElSelect, ElSwitch,
  ElTable, ElTableColumn, ElTag, ElTimeline, ElTimelineItem,
]) {
  app.component(component.name, component);
}
app.use(ElLoading);
app.mount('#app');
