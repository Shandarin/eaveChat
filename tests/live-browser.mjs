import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

export async function openDeployment({origin, task, dispatch, resume = false}) {
  const browser = await chromium.launch({channel:process.env.CHROME_CHANNEL});
  try {
    const page = await browser.newPage({locale:"zh-CN"});
    page.setDefaultTimeout(20_000);
    await page.addInitScript(({origin, key, owner, id}) => {
      if (location.origin === origin && !sessionStorage.getItem("eave"))
        sessionStorage.setItem("eave",JSON.stringify({key,owner,id}));
    }, {origin,key:task.key,owner:task.owner,id:resume ? task.id : undefined});
    await page.route(origin+"/**", async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.startsWith("/jobs")) {
        try {
          const response = await dispatch(new Request(request.url(), {
            method:request.method(), headers:request.headers(), body:request.postData() ?? undefined,
          }));
          return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:await response.text()});
        } catch (error) {
          console.error("Browser installer dispatch",path,error.name,path === "/jobs/models" ? error.message : "");
          return route.fulfill({status:500,json:{error:"本地验收服务请求失败"}});
        }
      }
      if (path !== "/" && !/^\/(?:assets\/)?[\w.-]+\.(?:js|css|png|ico|woff2?)$/.test(path)) return route.abort();
      return route.fulfill({path:fileURLToPath(new URL("../../eaveChat-page/dist"+(path === "/" ? "/index.html" : path),import.meta.url))});
    });
    if (resume) {
      await page.goto(origin);
    } else {
      const catalog = page.waitForResponse(response => response.url() === origin+"/jobs/models");
      await page.goto(origin);
      const response = await catalog;
      assert.ok(response.ok(),"Deployment catalog HTTP "+response.status());
      const models = await response.json();
      assert.ok(models.runpod?.models && models.runpod?.managedGPUs?.length,"Invalid deployment catalog");
      await page.getByRole("link",{name:"开始部署",exact:true}).first().click();
    }

    const heading = page.locator("#panel-title");
    const submit = page.locator("form.setup .submit .primary");
    const stage = async () => {
      await heading.filter({hasText:/聊天网站已就绪|部署需要处理|清理未完成|部署已清理/}).waitFor({timeout:25*60_000});
      return heading.innerText();
    };
    return {
      page, stage, close:() => browser.close(),
      async create({provider,model,gpu,account,cf,rp}) {
        await page.locator("#provider").selectOption(provider);
        await page.locator("#model").selectOption(model);
        await submit.click();
        await page.locator("#account").fill(account);
        await page.locator("#cf").fill(cf);
        await submit.click();
        await page.locator("#runpod-gpu").selectOption(gpu);
        await page.locator("#gpu-count").selectOption("1");
        await page.locator("#workers-min").fill("0");
        await page.locator("#workers-max").fill("1");
        await page.locator("#idle-timeout").fill("30");
        await page.locator("#rp").fill(rp);
        await submit.click();
        const created = page.waitForResponse(response => response.url() === origin+"/jobs" &&
          response.request().method() === "POST");
        await submit.click();
        assert.ok((await created).ok(),"Installer rejected the deployment form");
      },
      async upgrade(cf, {rp, gpu, gpuCount, idleTimeout = 45, conflict = false} = {}) {
        await page.locator("summary",{hasText:"部署管理"}).click();
        await page.locator("#cf").fill(cf);
        if (rp) await page.locator("#rp").fill(rp);
        if (gpu) await page.locator("#runpod-gpu").selectOption(gpu);
        if (gpuCount) await page.locator("#gpu-count").selectOption(String(gpuCount));
        assert.equal(await page.locator("#workers-min").inputValue(),"0");
        await page.locator("#workers-max").fill("2");
        await page.locator("#idle-timeout").fill(String(idleTimeout));
        await page.getByRole("button",{name:"保存、升级并验证"}).click();
        await heading.filter({hasText:conflict ? "正在清理部署" : /正在部署聊天网站|部署需要处理/}).waitFor();
      },
      async resumeDeploy(cf) {
        await page.locator("form.setup #cf").fill(cf);
        const advanced = page.waitForResponse(response => response.url().endsWith("/advance") &&
          response.request().method() === "POST");
        await page.getByRole("button",{name:"继续部署",exact:true}).click();
        assert.ok((await advanced).ok(),"Installer rejected the retry");
        await heading.filter({hasText:/正在部署聊天网站|聊天网站已就绪/}).waitFor();
      },
      async cleanup(name, cf, {resume = false, expected = "部署已清理"} = {}) {
        if (!resume) await page.locator("summary",{hasText:"取消并永久清理部署"}).click();
        const form = page.locator('form[data-action="cleanup"]');
        await form.locator("[name=confirm]").fill(name);
        await form.locator("#cleanup-cf").fill(cf);
        await form.getByRole("button",{name:resume ? "继续清理" : "永久删除资源",exact:true}).click();
        await heading.filter({hasText:expected}).waitFor({timeout:5*60_000});
      },
      async error(message) {
        const alert = page.getByRole("alert").filter({hasText:message});
        await alert.waitFor();
        assert.equal((await alert.innerText()).trim(),message);
      },
      async chat(url, owner) {
        const chat = await page.context().newPage();
        await chat.goto(url, {waitUntil:"domcontentloaded"});
        await chat.getByLabel("访问密钥").fill(owner);
        await chat.getByText("进入聊天",{exact:true}).click();
        const input = chat.getByRole("textbox",{name:"消息",exact:true});
        await input.waitFor();
        return {
          reload:async count => {
            await chat.reload();
            await input.waitFor();
            if (count) await chat.locator("article").nth(count-1).waitFor();
          },
          async send(prompt) {
            const replies = chat.locator("article.assistant");
            const count = await replies.count();
            await input.fill(prompt);
            await chat.getByRole("button",{name:"发送消息"}).click();
            const error = chat.getByRole("alert");
            await replies.nth(count).or(error).first().waitFor({timeout:14*60_000});
            if (await error.isVisible()) throw Error(await error.innerText());
            await chat.getByRole("button",{name:"发送消息"}).waitFor({timeout:14*60_000});
            return replies.nth(count).innerText();
          },
          history:async () => chat.locator("article").allTextContents(),
        };
      },
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}
