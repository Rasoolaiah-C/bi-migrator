from fastapi import APIRouter

from . import assistant, data_sources, extensions, jobs, projects, system, tests

router = APIRouter()
for module in (system, projects, data_sources, jobs, tests, extensions, assistant):
    router.include_router(module.router)
