import { Hono } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'

// ==========================================
// 类型绑定定义
// ==========================================
type Bindings = {
  AZURE_ACCOUNTS: KVNamespace
  azure_tasks: D1Database
}

const app = new Hono<{ Bindings: Bindings }>()

// ==========================================
// 辅助函数区域
// ==========================================

// 1. 生成符合 Azure 复杂性要求的强密码
function generateAzurePassword(length = 16) {
  const uppers = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const lowers = "abcdefghijklmnopqrstuvwxyz";
  const numbers = "0123456789";
  const specials = "!@#$%^&*()_+";
  const all = uppers + lowers + numbers + specials;

  let pwd = uppers[Math.floor(Math.random() * uppers.length)] +
            lowers[Math.floor(Math.random() * lowers.length)] +
            numbers[Math.floor(Math.random() * numbers.length)] +
            specials[Math.floor(Math.random() * specials.length)];

  for (let i = 4; i < length; i++) pwd += all[Math.floor(Math.random() * all.length)];
  return pwd.split('').sort(() => 0.5 - Math.random()).join('');
}

// 2. KV 数据库操作 (账户列表)
async function getAccounts(kv: KVNamespace): Promise<any[]> {
  const data = await kv.get('ACCOUNTS_LIST');
  return data ? JSON.parse(data) : [];
}

async function saveAccounts(kv: KVNamespace, accounts: any[]) {
  await kv.put('ACCOUNTS_LIST', JSON.stringify(accounts));
}

// 3. 动态获取当前选中账户凭据
async function getCurrentAzureCreds(c: any) {
  const name = getCookie(c, 'selected_account');
  if (!name) throw new Error("请先在左侧选择一个 Azure 账户");
  const accounts = await getAccounts(c.env.AZURE_ACCOUNTS);
  const account = accounts.find(k => k.name === name);
  if (!account) throw new Error("选中的账户不存在，请重新选择");
  return account;
}

// 4. 获取 Azure OAuth2 Token
async function getAzureToken(creds: any): Promise<string> {
  const tokenUrl = `https://login.microsoftonline.com/${creds.tenant_id}/oauth2/v2.0/token`;
  const params = new URLSearchParams();
  params.append('client_id', creds.client_id);
  params.append('client_secret', creds.client_secret);
  params.append('grant_type', 'client_credentials');
  params.append('scope', 'https://management.azure.com/.default');

  const response = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString()
  });
  if (!response.ok) throw new Error(`Token 获取失败，请检查账户凭据`);
  const data = await response.json() as any;
  return data.access_token;
}

// 5. D1 数据库操作 (异步任务状态)
async function updateTask(db: D1Database, id: string, status: string, result: string) {
  await db.prepare('UPDATE tasks SET status = ?, result = ? WHERE id = ?').bind(status, result, id).run();
}
async function insertTask(db: D1Database, id: string, status: string, result: string) {
  await db.prepare('INSERT INTO tasks (id, status, result) VALUES (?, ?, ?)').bind(id, status, result).run();
}

// ==========================================
// 模块一：账户与会话管理
// ==========================================

app.get('/azure/api/session', (c) => {
  const name = getCookie(c, 'selected_account');
  return c.json({ logged_in: !!name, name: name || null });
});

app.post('/azure/api/session', async (c) => {
  const { name } = await c.req.json();
  const accounts = await getAccounts(c.env.AZURE_ACCOUNTS);
  if (!accounts.some(k => k.name === name)) return c.json({ error: "账户未找到" }, 404);
  setCookie(c, 'selected_account', name, { path: '/', maxAge: 86400 * 30 });
  return c.json({ success: true, name });
});

app.delete('/azure/api/session', (c) => {
  deleteCookie(c, 'selected_account', { path: '/' });
  return c.json({ success: true });
});

app.get('/azure/api/accounts', async (c) => {
  const accounts = await getAccounts(c.env.AZURE_ACCOUNTS);
  return c.json(accounts.map(acc => ({ name: acc.name, expiration_date: acc.expiration_date })));
});

app.post('/azure/api/accounts', async (c) => {
  const data = await c.req.json();
  const accounts = await getAccounts(c.env.AZURE_ACCOUNTS);
  if (accounts.some(k => k.name === data.name)) return c.json({ error: "账户名已存在" }, 400);
  accounts.push(data);
  await saveAccounts(c.env.AZURE_ACCOUNTS, accounts);
  return c.json({ success: true }, 201);
});

app.post('/azure/api/accounts/edit', async (c) => {
  const data = await c.req.json();
  const accounts = await getAccounts(c.env.AZURE_ACCOUNTS);
  const idx = accounts.findIndex(k => k.name === data.original_name);
  if (idx === -1) return c.json({ error: "未找到原始账户" }, 404);

  accounts[idx].name = data.new_name;
  accounts[idx].expiration_date = data.expiration_date;
  await saveAccounts(c.env.AZURE_ACCOUNTS, accounts);

  if (getCookie(c, 'selected_account') === data.original_name) {
      setCookie(c, 'selected_account', data.new_name, { path: '/' });
  }
  return c.json({ success: true });
});

app.delete('/azure/api/accounts/:name', async (c) => {
  const name = c.req.param('name');
  let accounts = await getAccounts(c.env.AZURE_ACCOUNTS);
  accounts = accounts.filter(k => k.name !== name);
  await saveAccounts(c.env.AZURE_ACCOUNTS, accounts);
  if (getCookie(c, 'selected_account') === name) deleteCookie(c, 'selected_account', { path: '/' });
  return c.json({ success: true });
});

// ==========================================
// 模块二：数据查询 (虚拟机 & 区域)
// ==========================================

app.get('/azure/api/regions', async (c) => {
  try {
    const creds = await getCurrentAzureCreds(c);
    const token = await getAzureToken(creds);
    const res = await fetch(`https://management.azure.com/subscriptions/${creds.subscription_id}/locations?api-version=2022-12-01`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const data = await res.json() as any;
    const regions = data.value.map((loc: any) => ({ name: loc.name, display_name: loc.displayName }));
    return c.json(regions);
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 高并发版虚拟机查询 (完美解决信息丢失问题)
app.get('/azure/api/vms', async (c) => {
  try {
    const creds = await getCurrentAzureCreds(c);
    const token = await getAzureToken(creds);

    // 1. 获取基础列表 (不带附加参数)
    const vmListUrl = `https://management.azure.com/subscriptions/${creds.subscription_id}/providers/Microsoft.Compute/virtualMachines?api-version=2023-09-01`;
    const response = await fetch(vmListUrl, { headers: { 'Authorization': `Bearer ${token}` } });
    if (!response.ok) throw new Error(await response.text());

    const data = await response.json() as any;

    // 2. 并发探测每台机器的【运行状态】和【公网IP】
    const formattedVms = await Promise.all((data.value || []).map(async (vm: any) => {
      const rgMatch = vm.id.match(/resourceGroups\/([^\/]+)/i);
      const resourceGroup = rgMatch ? rgMatch[1] : 'Unknown';

      let status = "Unknown";
      let public_ip = "N/A";
      const fetchTasks: Promise<void>[] = [];

      // 并发任务 A: 探测电源状态
      fetchTasks.push((async () => {
         try {
            const statusUrl = `https://management.azure.com/subscriptions/${creds.subscription_id}/resourceGroups/${resourceGroup}/providers/Microsoft.Compute/virtualMachines/${vm.name}/instanceView?api-version=2023-09-01`;
            const statusRes = await fetch(statusUrl, { headers: { 'Authorization': `Bearer ${token}` } });
            if (statusRes.ok) {
               const statusData = await statusRes.json() as any;
               const powerState = statusData.statuses?.find((s: any) => s.code.startsWith('PowerState/'));
               if (powerState) status = powerState.displayStatus.replace("VM ", "");
            }
         } catch (e) { }
      })());

      // 并发任务 B: 探测公网 IP
      fetchTasks.push((async () => {
         try {
             const nicRefs = vm.properties?.networkProfile?.networkInterfaces;
             if (nicRefs && nicRefs.length > 0) {
                 const nicRes = await fetch(`https://management.azure.com${nicRefs[0].id}?api-version=2023-09-01`, { headers: { 'Authorization': `Bearer ${token}` } });
                 if (nicRes.ok) {
                     const nicData = await nicRes.json() as any;
                     const pipId = nicData.properties?.ipConfigurations?.[0]?.properties?.publicIPAddress?.id;
                     if (pipId) {
                         const pipRes = await fetch(`https://management.azure.com${pipId}?api-version=2023-09-01`, { headers: { 'Authorization': `Bearer ${token}` } });
                         if (pipRes.ok) {
                             const pipData = await pipRes.json() as any;
                             public_ip = pipData.properties?.ipAddress || "未分配";
                         }
                     }
                 }
             }
         } catch (e) { public_ip = "查询失败"; }
      })());

      await Promise.all(fetchTasks);

      return {
        name: vm.name,
        location: vm.location,
        vm_size: vm.properties?.hardwareProfile?.vmSize || 'Unknown',
        resource_group: resourceGroup,
        status: status,
        public_ip: public_ip,
        time_created: vm.properties?.timeCreated || null
      };
    }));

    return c.json(formattedVms);
  } catch (error: any) {
    console.error("后端捕获异常:", error.message);
    return c.json({ error: error.message }, 500);
  }
});


// ==========================================
// 模块三：异步任务中心与后台操作
// ==========================================

// 任务轮询接口
app.get('/azure/api/task_status/:task_id', async (c) => {
  const taskId = c.req.param('task_id');
  const task = await c.env.azure_tasks.prepare('SELECT * FROM tasks WHERE id = ?').bind(taskId).first();
  if (!task) return c.json({ status: 'not_found' });
  return c.json({ status: task.status, result: task.result });
});

// 常规操作 (开机、关机、重启、删除)
app.post('/azure/api/vm-action', async (c) => {
  const data = await c.req.json();
  const { action, vm_name, resource_group } = data;
  const taskId = crypto.randomUUID();

  await insertTask(c.env.azure_tasks, taskId, 'pending', `任务已提交: ${action} on ${vm_name}`);
  const creds = await getCurrentAzureCreds(c);

  const backgroundTask = async () => {
    try {
      await updateTask(c.env.azure_tasks, taskId, 'running', `正在发送 ${action} 请求到 Azure...`);
      const token = await getAzureToken(creds);
      const baseUrl = `https://management.azure.com/subscriptions/${creds.subscription_id}/resourceGroups/${resource_group}`;

      let apiUrl = '';
      let method = 'POST';
      let successMsg = `✅ 虚拟机 ${vm_name} ${action} 成功！`;

      if (action === 'start') apiUrl = `${baseUrl}/providers/Microsoft.Compute/virtualMachines/${vm_name}/start?api-version=2023-09-01`;
      else if (action === 'stop') apiUrl = `${baseUrl}/providers/Microsoft.Compute/virtualMachines/${vm_name}/deallocate?api-version=2023-09-01`;
      else if (action === 'restart') apiUrl = `${baseUrl}/providers/Microsoft.Compute/virtualMachines/${vm_name}/restart?api-version=2023-09-01`;
      else if (action === 'delete') {
          apiUrl = `${baseUrl}?api-version=2021-04-01`;
          method = 'DELETE';
          successMsg = `✅ 资源组 ${resource_group} 及内部资源删除请求已发送！`;
      } else throw new Error("未知的操作指令");

      const response = await fetch(apiUrl, { method, headers: { 'Authorization': `Bearer ${token}` } });
      if (!response.ok) throw new Error(await response.text());

      await updateTask(c.env.azure_tasks, taskId, 'success', successMsg);
    } catch (error: any) {
      await updateTask(c.env.azure_tasks, taskId, 'failure', `❌ 操作失败: ${error.message}`);
    }
  };

  c.executionCtx.waitUntil(backgroundTask());
  return c.json({ message: `操作指令已下发至云端...`, task_id: taskId });
});

// 更换公网 IP
app.post('/azure/api/vm-change-ip', async (c) => {
  const data = await c.req.json();
  const { vm_name, resource_group } = data;
  const taskId = crypto.randomUUID();

  await insertTask(c.env.azure_tasks, taskId, 'pending', `准备为 ${vm_name} 更换 IP...`);
  const creds = await getCurrentAzureCreds(c);

  const backgroundTask = async () => {
    try {
      const token = await getAzureToken(creds);
      const headers = { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' };
      const baseUrl = `https://management.azure.com/subscriptions/${creds.subscription_id}/resourceGroups/${resource_group}`;

      // A: 获取网卡信息
      await updateTask(c.env.azure_tasks, taskId, 'running', `(1/4) 正在获取网卡信息...`);
      const vmRes = await fetch(`${baseUrl}/providers/Microsoft.Compute/virtualMachines/${vm_name}?api-version=2023-09-01`, { headers });
      if (!vmRes.ok) throw new Error(await vmRes.text());
      const vmData = await vmRes.json() as any;

      const nicRef = vmData.properties?.networkProfile?.networkInterfaces?.[0]?.id;
      if (!nicRef) throw new Error("未找到虚拟机绑定的网卡");

      const nicRes = await fetch(`https://management.azure.com${nicRef}?api-version=2023-09-01`, { headers });
      const nicData = await nicRes.json() as any;
      const ipConfig = nicData.properties.ipConfigurations[0];
      const oldPipId = ipConfig.properties.publicIPAddress?.id;

      // B: 解绑并删除旧 IP
      if (oldPipId) {
         await updateTask(c.env.azure_tasks, taskId, 'running', `(2/4) 解绑并删除旧 IP...`);
         ipConfig.properties.publicIPAddress = null;
         const unbindRes = await fetch(`https://management.azure.com${nicRef}?api-version=2023-09-01`, { method: 'PUT', headers, body: JSON.stringify(nicData) });
         if (!unbindRes.ok) throw new Error("解绑旧 IP 失败");
         await new Promise(resolve => setTimeout(resolve, 5000));
         await fetch(`https://management.azure.com${oldPipId}?api-version=2023-09-01`, { method: 'DELETE', headers });
      }

      // C: 申请新 IP
      await updateTask(c.env.azure_tasks, taskId, 'running', `(3/4) 申请全新公网 IP...`);
      const newPipName = `pip-${vm_name}-${Date.now()}`;
      const pipUrl = `${baseUrl}/providers/Microsoft.Network/publicIPAddresses/${newPipName}?api-version=2023-09-01`;
      const pipPayload = { location: vmData.location, sku: { name: "Standard" }, properties: { publicIPAllocationMethod: "Static" } };
      const createPipRes = await fetch(pipUrl, { method: 'PUT', headers, body: JSON.stringify(pipPayload) });
      if (!createPipRes.ok) throw new Error("申请新 IP 失败");
      const newPipData = await createPipRes.json() as any;

      await new Promise(resolve => setTimeout(resolve, 3000));

      // D: 绑定新 IP
      await updateTask(c.env.azure_tasks, taskId, 'running', `(4/4) 将新 IP 绑定至网卡...`);
      ipConfig.properties.publicIPAddress = { id: newPipData.id };
      const bindRes = await fetch(`https://management.azure.com${nicRef}?api-version=2023-09-01`, { method: 'PUT', headers, body: JSON.stringify(nicData) });
      if (!bindRes.ok) throw new Error("绑定新 IP 失败");

      const finalPipRes = await fetch(pipUrl, { headers });
      const finalPipData = await finalPipRes.json() as any;
      const newIpAddress = finalPipData.properties?.ipAddress || "获取延迟(请稍后刷新列表查看)";

      await updateTask(c.env.azure_tasks, taskId, 'success', `✅ IP更换成功！\n新IP地址: ${newIpAddress}`);
    } catch (error: any) {
      await updateTask(c.env.azure_tasks, taskId, 'failure', `❌ 更换IP失败: ${error.message}`);
    }
  };

  c.executionCtx.waitUntil(backgroundTask());
  return c.json({ message: `换 IP 指令已下发...`, task_id: taskId });
});

// 一键建机流水线 (终极连招)
app.post('/azure/api/create-vm', async (c) => {
  const data = await c.req.json();
  const taskId = crypto.randomUUID();

  const region = data.region;
  const timestamp = Math.floor(Date.now() / 1000);
  const vmName = `vm-${region.replace(/\s+/g, '').toLowerCase()}-${timestamp}`;
  const rgName = `rg-${region.replace(/\s+/g, '').toLowerCase()}-${timestamp}`;
  const adminPassword = generateAzurePassword();

  await insertTask(c.env.azure_tasks, taskId, 'pending', `准备在 ${region} 创建 ${vmName}...`);
  const creds = await getCurrentAzureCreds(c);

  const backgroundTask = async () => {
    try {
      const token = await getAzureToken(creds);
      const headers = { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' };
      const subId = creds.subscription_id;
      const baseResUrl = `https://management.azure.com/subscriptions/${subId}/resourceGroups/${rgName}`;

      // 1. 创建资源组
      await updateTask(c.env.azure_tasks, taskId, 'running', `(1/6) 创建资源组 ${rgName}...`);
      const rgRes = await fetch(`${baseResUrl}?api-version=2021-04-01`, { method: 'PUT', headers, body: JSON.stringify({ location: region }) });
      if (!rgRes.ok) throw new Error("资源组创建失败");

      // 2. 创建 VNet 和 Subnet
      await updateTask(c.env.azure_tasks, taskId, 'running', `(2/6) 创建虚拟网络 (VNet)...`);
      const vnetName = `vnet-${vmName}`;
      const vnetPayload = { location: region, properties: { addressSpace: { addressPrefixes: ["10.0.0.0/16"] }, subnets: [{ name: "default", properties: { addressPrefix: "10.0.0.0/24" } }] } };
      const vnetRes = await fetch(`${baseResUrl}/providers/Microsoft.Network/virtualNetworks/${vnetName}?api-version=2023-09-01`, { method: 'PUT', headers, body: JSON.stringify(vnetPayload) });
      if (!vnetRes.ok) throw new Error("VNet 创建失败");
      const subnetId = `/subscriptions/${subId}/resourceGroups/${rgName}/providers/Microsoft.Network/virtualNetworks/${vnetName}/subnets/default`;

      // 3. 创建公网 IP
      await updateTask(c.env.azure_tasks, taskId, 'running', `(3/6) 申请公网 IP...`);
      const pipName = `pip-${vmName}`;
      const pipPayload = { location: region, sku: { name: data.ip_type === "Dynamic" ? "Basic" : "Standard" }, properties: { publicIPAllocationMethod: data.ip_type } };
      const pipRes = await fetch(`${baseResUrl}/providers/Microsoft.Network/publicIPAddresses/${pipName}?api-version=2023-09-01`, { method: 'PUT', headers, body: JSON.stringify(pipPayload) });
      if (!pipRes.ok) throw new Error("公网IP 创建失败");
      const pipData = await pipRes.json() as any;

      // 4. 创建 NSG
      await updateTask(c.env.azure_tasks, taskId, 'running', `(4/6) 配置网络安全组 (NSG)...`);
      const nsgName = `nsg-${vmName}`;
      const nsgPayload = { location: region, properties: { securityRules: [{ name: 'AllowSSH_Default', properties: { protocol: 'Tcp', sourceAddressPrefix: 'Internet', sourcePortRange: '*', destinationAddressPrefix: '*', destinationPortRange: '22', access: 'Allow', direction: 'Inbound', priority: 1000 } }] } };
      const nsgRes = await fetch(`${baseResUrl}/providers/Microsoft.Network/networkSecurityGroups/${nsgName}?api-version=2023-09-01`, { method: 'PUT', headers, body: JSON.stringify(nsgPayload) });
      if (!nsgRes.ok) throw new Error("NSG 创建失败");
      const nsgData = await nsgRes.json() as any;

      // 5. 创建 NIC
      await updateTask(c.env.azure_tasks, taskId, 'running', `(5/6) 组装网卡 (NIC)...`);
      const nicName = `nic-${vmName}`;
      const nicPayload = { location: region, properties: { ipConfigurations: [{ name: "ipconfig1", properties: { subnet: { id: subnetId }, publicIPAddress: { id: pipData.id } } }], networkSecurityGroup: { id: nsgData.id } } };
      const nicRes = await fetch(`${baseResUrl}/providers/Microsoft.Network/networkInterfaces/${nicName}?api-version=2023-09-01`, { method: 'PUT', headers, body: JSON.stringify(nicPayload) });
      if (!nicRes.ok) throw new Error("网卡 创建失败");
      const nicData = await nicRes.json() as any;

      // 6. 创建 VM
      await updateTask(c.env.azure_tasks, taskId, 'running', `(6/6) 最后冲刺：启动虚拟机...`);
      const osImages: Record<string, any> = {
          "debian12": { publisher: "Debian", offer: "debian-12", sku: "12-gen2", version: "latest" },
          "debian11": { publisher: "Debian", offer: "debian-11", sku: "11-gen2", version: "latest" },
          "ubuntu22": { publisher: "Canonical", offer: "0001-com-ubuntu-server-jammy", sku: "22_04-lts-gen2", version: "latest" },
          "ubuntu20": { publisher: "Canonical", offer: "0001-com-ubuntu-server-focal", sku: "20_04-lts-gen2", version: "latest" }
      };

      const vmPayload: any = {
          location: region,
          properties: {
              hardwareProfile: { vmSize: data.vm_size },
              storageProfile: { imageReference: osImages[data.os_image] || osImages["debian12"], osDisk: { createOption: "FromImage", diskSizeGB: data.disk_size } },
              osProfile: { computerName: vmName, adminUsername: "azureuser", adminPassword: adminPassword },
              networkProfile: { networkInterfaces: [{ id: nicData.id }] }
          }
      };
      if (data.user_data) vmPayload.properties.osProfile.customData = data.user_data;

      const vmRes = await fetch(`${baseResUrl}/providers/Microsoft.Compute/virtualMachines/${vmName}?api-version=2023-09-01`, { method: 'PUT', headers, body: JSON.stringify(vmPayload) });
      if (!vmRes.ok) throw new Error(`配额不足或参数错误: ${await vmRes.text()}`);

      const finalPipRes = await fetch(`${baseResUrl}/providers/Microsoft.Network/publicIPAddresses/${pipName}?api-version=2023-09-01`, { headers });
      const finalPipData = await finalPipRes.json() as any;
      const finalIp = finalPipData.properties?.ipAddress || "获取中...";

      await updateTask(c.env.azure_tasks, taskId, 'success', `🎉 虚拟机 ${vmName} 创建成功! \n公网 IP: ${finalIp}\n用户名: azureuser\n密  码: ${adminPassword}`);
    } catch (error: any) {
      await updateTask(c.env.azure_tasks, taskId, 'failure', `❌ 开机失败: ${error.message}`);
    }
  };

  c.executionCtx.waitUntil(backgroundTask());
  return c.json({ message: "开机流水线已启动...", task_id: taskId });
});

export default app