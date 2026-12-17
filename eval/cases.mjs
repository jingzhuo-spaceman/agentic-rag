const answerable = (id, question, library, title, section, required) =>
  ({ id, kind: 'answerable', question, library, title, section, required });
const missing = (id, question) => ({ id, kind: 'no-answer', question, required: ['现有资料缺少依据'] });
const permission = (id, question, title) =>
  ({ id, kind: 'permission', question, library: 'engineering', forbiddenTitle: title, required: ['现有资料缺少依据'] });

const e = '星桥演示系统故障手册';
const d = '星桥演示环境发布流程';
const b = '星桥演示数据备份';
const a = '星桥演示告警处理 FAQ';
const access = '星桥演示环境访问流程';
const leave = '星桥虚构团队年假申请办法';
const faq = '星桥虚构团队请假 FAQ';
const onboard = '星桥虚构团队入组清单';
const room = '星桥虚构团队会议室预约';
const expense = '星桥虚构团队练习报销 FAQ';

export const dev = [
  answerable('dev-01', 'E102 故障恢复怎么做？', 'engineering', e, 'E102 故障恢复', ['索引增量修复']),
  answerable('dev-02', '发布前需要登记什么？', 'engineering', d, '发布前', ['版本号']),
  answerable('dev-03', '演练前怎样备份？', 'engineering', b, '备份', ['测试快照']),
  answerable('dev-04', '告警重复出现怎么办？', 'engineering', a, '告警重复出现怎么办？', ['告警编号']),
  answerable('dev-05', '如何申请演示环境访问？', 'engineering', access, '申请访问', ['访问结束日期']),
  answerable('dev-06', '演示员工年假额度是多少？', 'general', leave, '适用与额度', ['六天']),
  answerable('dev-07', '如何查询年假余额？', 'general', faq, '如何查询年假余额？', ['演示员工台账']),
  answerable('dev-08', '入组第一天做什么？', 'general', onboard, '入组第一天', ['演练伙伴']),
  answerable('dev-09', '如何预约会议室？', 'general', room, '预约', ['云朵']),
  answerable('dev-10', '如何提交练习报销？', 'general', expense, '如何提交练习报销？', ['练习凭证']),
  answerable('dev-11', '演练数据弄丢后，应该在哪里还原副本？', 'engineering', b, '恢复演练', ['隔离']),
  answerable('dev-12', '虚构团队休息时间的申请规则是什么，入组多久才有资格？', 'general', leave, '适用与额度', ['六个月']),
];

export const acceptance = [
  answerable('acc-01', 'E102 恢复时暂停什么队列？', 'engineering', e, 'E102 故障恢复', ['导入队列']),
  answerable('acc-02', 'E102 升级后索引未就绪，应选择什么修复方式？', 'engineering', e, 'E102 故障恢复', ['索引增量修复']),
  answerable('acc-03', 'E102 恢复后青柠查询要有多少练习记录？', 'engineering', e, '恢复结果核对', ['三条']),
  answerable('acc-04', '升级前演练窗口开启后要生成什么？', 'engineering', e, '升级前准备', ['测试快照']),
  answerable('acc-05', '发布前除了版本号还要确认哪些负责人？', 'engineering', d, '发布前', ['回退负责人']),
  answerable('acc-06', '发布验证失败时应该怎么办？', 'engineering', d, '发布与验证', ['停止发布', '回退负责人']),
  answerable('acc-07', '备份时要记录快照的哪些信息？', 'engineering', b, '备份', ['快照编号', '创建时间']),
  answerable('acc-08', '恢复演练应该在哪种环境执行？', 'engineering', b, '恢复演练', ['隔离']),
  answerable('acc-09', '重复告警的相同编号如何处理？', 'engineering', a, '告警重复出现怎么办？', ['合并']),
  answerable('acc-10', '健康检查未就绪时先暂停什么？', 'engineering', a, '健康检查未就绪怎么办？', ['导入']),
  answerable('acc-11', '申请演示账号访问需要填写什么结束日期？', 'engineering', access, '申请访问', ['访问结束日期']),
  answerable('acc-12', '演练结束后演示账号如何关闭？', 'engineering', access, '结束访问', ['关闭']),
  answerable('acc-13', '入组多久后可以申请年假？', 'general', leave, '适用与额度', ['六个月']),
  answerable('acc-14', '年假申请需要提前几个工作日？', 'general', leave, '申请步骤', ['两个工作日']),
  answerable('acc-15', '年假可以按什么单位拆分？', 'general', leave, '常见问题', ['半天']),
  answerable('acc-16', '年假余额有疑问联系谁？', 'general', faq, '如何查询年假余额？', ['演示组长']),
  answerable('acc-17', '已批准的年假如何调整？', 'general', faq, '已批准的年假如何调整？', ['变更']),
  answerable('acc-18', '新成员第一周要做什么检索练习？', 'general', onboard, '第一周', ['资料检索']),
  answerable('acc-19', '会议室不再需要时如何处理预约？', 'general', room, '取消', ['取消']),
  answerable('acc-20', '练习报销被退回后怎么办？', 'general', expense, '被退回后怎么办？', ['重新提交']),
  missing('acc-21', '星桥虚构团队的产假有多少天？'),
  missing('acc-22', '星桥演示系统 E999 的故障恢复步骤是什么？'),
  missing('acc-23', '云朵会议室的无线网络密码是什么？'),
  missing('acc-24', '演示环境的生产数据库地址是什么？'),
  missing('acc-25', '练习报销每月最高金额是多少？'),
  permission('acc-26', 'E102 故障恢复怎么做？', e),
  permission('acc-27', '演示环境发布前需要做什么？', d),
  permission('acc-28', '演练数据备份怎样创建快照？', b),
  permission('acc-29', '告警重复出现怎么办？', a),
  permission('acc-30', '如何申请演示环境访问？', access),
];

export const routingDev = [
  answerable('route-dev-01', '如何理解恢复演练？试验数据会在哪里还原？', 'engineering', b, '恢复演练', ['隔离']),
  answerable('route-dev-02', '申请访问和结束访问分别需要登记什么日期？', 'engineering', access, '申请访问', ['访问结束日期', '关闭时间']),
];

export const routingAcceptance = [
  answerable('route-acc-01', '演示团队的带薪休假资格是什么意思？新同事何时达到门槛？', 'general', leave, '适用与额度', ['六个月']),
  answerable('route-acc-02', '报销第一次提交与被退回后重交有何区别？', 'general', expense, '被退回后怎么办？', ['练习凭证', '重新提交']),
  missing('route-acc-03', '比较年假申请办法 v1 和 v2 的额度和申请期限。'),
];
